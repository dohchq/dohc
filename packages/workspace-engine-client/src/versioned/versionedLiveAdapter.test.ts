import { ProtocolShapeError } from "../wireSchema";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonValue, Request, Response } from "../protocol";
import { type MinimalDaemonClient } from "../live/daemonLiveAdapter";
import {
  WORKSPACE_METHOD,
  decodeWorkspaceResult,
  type ConflictRecord,
  type WorkspaceMethod,
} from "../workspace/workspaceWireContract";
import { VERSIONED_METHOD, type VersionedMethod } from "./versionedWireContract";
import { VersionedLiveAdapter } from "./versionedLiveAdapter";
import { VersionedLoopbackEngine } from "../testing/versionedLoopbackEngine";

const WORKSPACE = "workspace";
const SENTINEL = new Error("captured");

const snapshot = {
  workspaceId: WORKSPACE,
  versionId: "main",
  objectId: "object",
  path: "a.md",
  text: "hello",
  contentKind: "text",
  sha256: "a".repeat(64),
  byteLength: 5,
  blobSha256: "a".repeat(64),
  updatedAtMs: 1,
  latestMomentId: "moment",
  metadataOrigin: "api",
  metadataSummary: "Updated a.md",
  metadataCorrelationId: "capture-1",
} as const;
const conflictState = {
  path: "a.md",
  contentKind: "text",
  snapshot,
  binarySha256: null,
  binaryByteLength: null,
  binaryObjectId: null,
  binaryLatestMomentId: null,
  metadataSummary: null,
  metadataCorrelationId: null,
} as const;
const conflict: ConflictRecord = {
  id: "conflict",
  workspaceId: WORKSPACE,
  path: "a.md",
  targetVersionId: "main",
  sourceVersionId: "draft",
  createdAtMs: 1,
  updatedAtMs: 2,
  status: "open",
  chosenFrom: "current",
  resolution: null,
  metadata: { origin: "merge", summary: null, correlationId: null },
  base: conflictState,
  current: conflictState,
  incoming: conflictState,
};

const collectionSummary = {
  path: "projects",
  objectId: "object-projects",
  status: "degraded",
  reasons: [{ code: "unknown-field-reference", path: "/views/0/groupBy" }],
};
const collectionRecord = {
  id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
  path: "projects/roadmap.md",
  conflicted: true,
  values: [
    {
      field: "status",
      value: "active",
      validation: { status: "valid" },
      resolvedRelations: [],
    },
    {
      field: "legacy",
      value: { nested: [1, true, null] },
      validation: { status: "untyped" },
      resolvedRelations: [{ recordId: "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb", label: "Linked" }],
    },
  ],
};

const WORKSPACE_DECODER_CASES: Array<{
  method: WorkspaceMethod;
  valid: Parameters<typeof decodeWorkspaceResult>[1];
}> = [
  { method: WORKSPACE_METHOD.open, valid: { workspace: WORKSPACE } },
  { method: WORKSPACE_METHOD.close, valid: { closed: true } },
  {
    method: WORKSPACE_METHOD.conflictsList,
    valid: { conflicts: [conflict], nextAfterConflictId: null },
  },
  { method: WORKSPACE_METHOD.conflictsOpen, valid: { inserted: true } },
  {
    method: WORKSPACE_METHOD.conflictsResolve,
    valid: { conflict, placed: true, write: null, delete: null },
  },
  {
    method: WORKSPACE_METHOD.collectionsList,
    valid: { collections: [collectionSummary], nextCursor: null },
  },
  {
    method: WORKSPACE_METHOD.collectionsListPendingAdoptions,
    valid: {
      adoptions: [
        {
          versionId: "main",
          recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
          collectionPath: "projects",
          filePath: "projects/roadmap.md",
          objectId: "object",
        },
      ],
      nextCursor: {
        filePath: "projects/roadmap.md",
        recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    },
  },
  {
    method: WORKSPACE_METHOD.collectionsGet,
    valid: {
      ...collectionSummary,
      schema: {
        name: "Projects",
        description: null,
        fields: [{ name: "status", type: "text" }],
        views: [
          {
            name: "All",
            kind: "table",
            groupBy: null,
            sort: [{ field: "status", direction: "asc" }],
            visibleFields: null,
            dateField: null,
          },
        ],
      },
      recordCount: 1,
    },
  },
  {
    method: WORKSPACE_METHOD.collectionsQuery,
    valid: {
      collection: collectionSummary,
      records: [collectionRecord],
      groups: [{ value: "active", records: [collectionRecord] }],
      nextCursor: {
        sortValues: [{ present: true, value: "active" }],
        recordPath: collectionRecord.path,
        recordId: collectionRecord.id,
      },
    },
  },
  {
    method: WORKSPACE_METHOD.collectionsGetRecord,
    valid: {
      collection: collectionSummary,
      record: collectionRecord,
      history: [
        {
          historyId: 1,
          field: "status",
          previous: { present: false, value: null },
          next: { present: true, value: "active" },
          authorOriginId: null,
          actorKind: null,
          onBehalfOf: null,
          depth: null,
          recordedAtMs: 1,
          automationRun: null,
          linkAuthor: null,
        },
      ],
      nextBeforeHistoryId: null,
    },
  },
  {
    method: WORKSPACE_METHOD.watcherStatus,
    valid: {
      running: true,
      degraded: false,
      terminal: false,
      phase: "ready",
      noAtomicPlacement: false,
      recoveryUnavailable: false,
      secretKeyChecked: true,
      deferredWrites: [],
      keptFiles: [],
      captureRecoveries: [],
      mergeRemovals: [],
      heldFiles: [],
      outsideChanges: [],
      retainedCopies: { count: 0, bytes: 0 },
    },
  },
  {
    method: WORKSPACE_METHOD.captureClearRecovery,
    valid: { cleared: true },
  },
  {
    method: WORKSPACE_METHOD.captureFlush,
    valid: { deferredWrites: [], settled: true, running: true, degraded: false, heldFiles: [] },
  },
  {
    method: WORKSPACE_METHOD.captureSetAuthor,
    valid: { updated: true },
  },
];

describe("VersionedLiveAdapter", () => {
  it("keeps the home count separate from evidence for a build's paths", async () => {
    const requests: Request[] = [];
    const adapter = new VersionedLiveAdapter(
      {
        close() {},
        async sendRequest(request) {
          requests.push(request);
          const result = requests.length === 2 ? { applied: 7, unrelatedSince: 0 } : { applied: 7 };
          return { id: request.id, result };
        },
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    expect(await adapter.remoteChangesApplied()).toBe(7);
    const paths = ["orders", "shared/rates.ts"];
    expect(await adapter.remoteChangesForPaths(0, paths)).toEqual({
      applied: 7,
      unrelatedSince: 0,
    });
    expect(await adapter.remoteChangesForPaths(0, paths)).toEqual({ applied: 7 });
    expect(await adapter.remoteChangesForPaths(undefined, paths)).toEqual({ applied: 7 });
    expect(requests.map(({ method, params }) => [method, params])).toEqual([
      ["sync.remoteChanges", {}],
      ["sync.remoteChanges", { since: 0, paths }],
      ["sync.remoteChanges", { since: 0, paths }],
      ["sync.remoteChanges", { paths }],
    ]);
  });

  it("retries a held path with the real flush and retried result", async () => {
    const result = {
      deferredWrites: [],
      settled: true,
      running: true,
      degraded: false,
      retried: false,
      heldFiles: [],
    };
    const requests: Request[] = [];
    const adapter = new VersionedLiveAdapter(
      {
        close() {},
        async sendRequest(request) {
          requests.push(request);
          return { id: request.id, result };
        },
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    expect(await adapter.retryHeldCapture("notes/held.md")).toEqual(result);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "capture.retryHeld",
      params: { path: "notes/held.md" },
    });
  });

  it("throws a version change that files stopped or that left files unwritten", async () => {
    const version = {
      id: "v2",
      workspaceId: WORKSPACE,
      kind: "named",
      name: "Two",
      createdAtMs: 1,
    };
    let answer: JsonValue = version;
    const adapter = new VersionedLiveAdapter(
      { close() {}, sendRequest: async (request) => ({ id: request.id, result: answer }) },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    const change = {
      switch: () => adapter.setActiveVersion({ workspaceId: WORKSPACE, versionId: "v2" }),
      create: () =>
        adapter.createNamedVersion({ workspaceId: WORKSPACE, name: "Two", fromVersionId: "main" }),
    };
    expect(await change.switch()).toEqual(version);
    expect(await change.create()).toEqual(version);

    const large = { path: "a.md", byteLength: 12, limitBytes: 10 };
    const blocked = [
      { reason: "too-large" as const, count: 1, files: [large] },
      { reason: "open" as const, count: 4, files: [{ path: "b.md" }] },
    ];
    answer = { blocked };
    // The window reads the code and message every refusal has.
    const refused = {
      name: "DaemonRefusalError",
      wireCode: "INTERNAL",
      message: "file-write-incomplete",
      disposition: "terminal",
      outcome: { kind: "blocked", files: blocked },
    };
    await expect(change.switch()).rejects.toMatchObject(refused);
    await expect(change.create()).rejects.toMatchObject(refused);

    const unwritten = [{ reason: "new-edit" as const, count: 1, files: [{ path: "a.md" }] }];
    answer = { ...version, unwritten };
    await expect(change.switch()).rejects.toMatchObject({
      ...refused,
      outcome: { kind: "unwritten", files: unwritten },
    });
    // Making a version writes no file.
    await expect(change.create()).rejects.toBeInstanceOf(ProtocolShapeError);
  });

  it("refuses authored text above 10 MiB", async () => {
    const loopback = new VersionedLoopbackEngine();
    const adapter = new VersionedLiveAdapter(
      { sendRequest: (request) => loopback.sendRequest(request), close: () => undefined },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    await expect(
      adapter.writeTextFile({
        workspaceId: WORKSPACE,
        versionId: "main",
        path: "large.txt",
        text: "a".repeat(10 * 1024 * 1024 - 2) + "€",
        metadata: { origin: "api" },
      }),
    ).rejects.toThrow();
  });

  it("replays only the exact authored create request", async () => {
    const loopback = new VersionedLoopbackEngine();
    const adapter = new VersionedLiveAdapter(
      {
        sendRequest: (request) => loopback.sendRequest(request),
        close: () => undefined,
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    await adapter.ensureMainVersion({ workspaceId: WORKSPACE });
    const input = {
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "new.md",
      text: "original",
      publish: true,
      createOnly: true,
      requestId: "create-request",
      metadata: { origin: "api" as const },
    };
    const first = await adapter.writeTextFile(input);
    const replay = await adapter.writeTextFile(input);
    expect(replay.deduped).toBe(true);
    expect(replay.moment.momentId).toBe(first.moment.momentId);
    await expect(adapter.writeTextFile({ ...input, text: "changed" })).rejects.toThrow();
    await expect(adapter.writeTextFile({ ...input, requestId: "other-create" })).rejects.toThrow(
      "target-path-exists",
    );
    const ordinary = {
      ...input,
      createOnly: false,
      path: "ordinary.md",
      requestId: "ordinary-request",
    };
    await adapter.writeTextFile(ordinary);
    await expect(adapter.writeTextFile({ ...ordinary, createOnly: true })).rejects.toThrow();
  });

  it("replays a retried binary restore that brought its object back", async () => {
    const loopback = new VersionedLoopbackEngine();
    const adapter = new VersionedLiveAdapter(
      {
        sendRequest: (request) => loopback.sendRequest(request),
        close: () => undefined,
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    await adapter.ensureMainVersion({ workspaceId: WORKSPACE });
    const bytes = Buffer.from("%PDF-1.7 flyer");
    const created = await adapter.writeBinaryFile({
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "flyer.pdf",
      bytes,
      metadata: { origin: "api" },
    });
    const deleted = await adapter.deleteTextFile({
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "flyer.pdf",
      metadata: { origin: "api" },
    });
    const restore = {
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "flyer.pdf",
      bytes,
      requestId: "restore-key",
      restoreBeforeMomentId: deleted.moment.momentId,
      metadata: { origin: "restore" },
    } as const;
    const first = await adapter.writeBinaryFile(restore);
    const retried = await adapter.writeBinaryFile(restore);
    expect(first.object.id).toBe(created.object.id);
    expect(retried).toEqual({ ...first, deduped: true });
  });

  it("refuses a body requestId beside the envelope key on every versioned mutation", async () => {
    const loopback = new VersionedLoopbackEngine();
    const adapter = new VersionedLiveAdapter(
      {
        sendRequest: (request) => loopback.sendRequest(request),
        close: () => undefined,
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    await adapter.ensureMainVersion({ workspaceId: WORKSPACE });
    const seeded = await adapter.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "seed.md",
      text: "seed",
      metadata: { origin: "api" },
    });
    const before = (await adapter.listMoments({ workspaceId: WORKSPACE })).moments.length;
    const bytes = Buffer.from("body");
    const blob = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytesBase64: bytes.toString("base64"),
    };
    const cases: Array<[VersionedMethod, { [key: string]: JsonValue }]> = [
      [
        VERSIONED_METHOD.textWrite,
        { versionId: "main", path: "body.md", text: "body", origin: "api" },
      ],
      [
        VERSIONED_METHOD.textWriteBlob,
        { versionId: "main", path: "body.md", ...blob, origin: "api" },
      ],
      [
        VERSIONED_METHOD.binaryWrite,
        { versionId: "main", path: "body.bin", bytes: [1, 2], origin: "api" },
      ],
      [
        VERSIONED_METHOD.binaryWriteBlob,
        { versionId: "main", path: "body.bin", ...blob, origin: "api" },
      ],
      [
        VERSIONED_METHOD.textRename,
        { versionId: "main", fromPath: "seed.md", toPath: "moved.md", origin: "api" },
      ],
      [VERSIONED_METHOD.textDelete, { versionId: "main", path: "seed.md", origin: "api" }],
      [
        VERSIONED_METHOD.textRollback,
        {
          versionId: "main",
          path: "seed.md",
          mutationMomentId: seeded.moment.momentId,
          origin: "restore",
        },
      ],
      [
        VERSIONED_METHOD.versionsMerge,
        { path: "seed.md", sourceVersionId: "main", targetVersionId: "main", origin: "api" },
      ],
    ];
    let id = 100;
    for (const [method, params] of cases) {
      for (const bodyKey of ["body-key", "other-key"]) {
        await expect(
          loopback.sendRequest({
            id: id++,
            method,
            workspace: WORKSPACE,
            idempotencyKey: "body-key",
            params: { ...params, requestId: bodyKey },
          }),
        ).rejects.toThrow("invalid parameters");
      }
    }
    expect((await adapter.listMoments({ workspaceId: WORKSPACE })).moments).toHaveLength(before);
    const written = await adapter.writeTextFile({
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "body.md",
      text: "body",
      requestId: "body-key",
      metadata: { origin: "api" },
    });
    expect(written.deduped).toBe(false);
  });

  it("hydrates a withheld conflict side through the text blob route", async () => {
    const body = "an over-cap side body";
    const bodySha = createHash("sha256").update(body, "utf8").digest("hex");
    const withheld: ConflictRecord = {
      ...conflict,
      current: {
        ...conflictState,
        snapshot: {
          ...snapshot,
          text: null,
          inbandLimitBytes: 128 * 1024,
          byteLength: body.length,
          blobSha256: bodySha,
        },
      },
    };
    const requests: Request[] = [];
    const client: MinimalDaemonClient = {
      close: () => undefined,
      async sendRequest(request): Promise<Response> {
        requests.push(request);
        if (request.method === WORKSPACE_METHOD.conflictsList) {
          return {
            id: request.id,
            result: { conflicts: [withheld], nextAfterConflictId: null },
          };
        }
        expect(request.method).toBe(VERSIONED_METHOD.textReadBlob);
        expect((request.params as { sha256?: string }).sha256).toBe(bodySha);
        return {
          id: request.id,
          result: {
            bytesBase64: Buffer.from(body, "utf8").toString("base64"),
          },
        };
      },
    };
    const adapter = new VersionedLiveAdapter(client, WORKSPACE, {
      workspaceId: WORKSPACE,
    });

    const listed = await adapter.listTextConflicts({ workspaceId: WORKSPACE });
    expect(listed.conflicts).toHaveLength(1);
    const hydrated = listed.conflicts[0]!.current.snapshot;
    expect(hydrated?.text).toBe(body);
    expect(hydrated?.inbandLimitBytes).toBeUndefined();
    expect(listed.conflicts[0]!.base.snapshot?.text).toBe("hello");
    expect(listed.conflicts[0]!.incoming.snapshot?.text).toBe("hello");
    expect(
      requests.filter((request) => request.method === VERSIONED_METHOD.textReadBlob),
    ).toHaveLength(1);
  });

  it("reads only the saves a conflict's sides do not hold already", async () => {
    const [mine, other] = ["suitcase", "small bag"].map((text) => ({
      text,
      sha: createHash("sha256").update(text, "utf8").digest("hex"),
    }));
    const save = (
      id: string,
      thisComputer: boolean,
      { text, sha }: { text: string; sha: string },
    ) => ({
      ...{ id, thisComputer, savedAtMs: 1, blobSha256: sha },
    });
    const joined = {
      ...conflict,
      incoming: {
        ...conflictState,
        snapshot: { ...snapshot, text: other!.text, blobSha256: other!.sha },
      },
      review: {
        id: "review",
        edited: false,
        saves: [save("a", true, mine!), save("b", false, other!)],
      },
    };
    const read: unknown[] = [];
    const client: MinimalDaemonClient = {
      close: () => undefined,
      async sendRequest(request): Promise<Response> {
        if (request.method === WORKSPACE_METHOD.conflictsList)
          return { id: request.id, result: { conflicts: [joined], nextAfterConflictId: null } };
        read.push((request.params as { sha256?: string }).sha256);
        return {
          id: request.id,
          result: { bytesBase64: Buffer.from(mine!.text, "utf8").toString("base64") },
        };
      },
    };
    const adapter = new VersionedLiveAdapter(client, WORKSPACE, { workspaceId: WORKSPACE });
    const listed = await adapter.listTextConflicts({ workspaceId: WORKSPACE });
    expect(listed.conflicts[0]!.review?.saves.map(({ text }) => text)).toEqual([
      "suitcase",
      "small bag",
    ]);
    expect(read).toEqual([mine!.sha]);
  });

  it("cuts a hydrated conflict page to its byte budget before fetching bodies", async () => {
    const body = "rebuilt";
    const bodySha = createHash("sha256").update(body, "utf8").digest("hex");
    const huge = (id: string): ConflictRecord => ({
      ...conflict,
      id,
      base: { ...conflictState, snapshot: null },
      incoming: { ...conflictState, snapshot: null },
      current: {
        ...conflictState,
        snapshot: {
          ...snapshot,
          text: null,
          inbandLimitBytes: 128 * 1024,
          // Each side alone fits the budget; two together cannot.
          byteLength: 5 * 1024 * 1024,
          blobSha256: bodySha,
        },
      },
    });
    const requests: Request[] = [];
    const client: MinimalDaemonClient = {
      close: () => undefined,
      async sendRequest(request): Promise<Response> {
        requests.push(request);
        if (request.method === WORKSPACE_METHOD.conflictsList) {
          return {
            id: request.id,
            result: {
              conflicts: [huge("conflict-a"), huge("conflict-b")],
              nextAfterConflictId: null,
            },
          };
        }
        return {
          id: request.id,
          result: { bytesBase64: Buffer.from(body, "utf8").toString("base64") },
        };
      },
    };
    const adapter = new VersionedLiveAdapter(client, WORKSPACE, {
      workspaceId: WORKSPACE,
    });

    const listed = await adapter.listTextConflicts({ workspaceId: WORKSPACE });
    expect(listed.conflicts).toHaveLength(1);
    expect(listed.conflicts[0]!.id).toBe("conflict-a");
    expect(listed.conflicts[0]!.current.snapshot?.text).toBe(body);
    // The caller continues from the row the cut stopped at, not the daemon's
    // own continuation, or the dropped conflict would never be served.
    expect(listed.nextAfterConflictId).toBe("conflict-a");
    expect(
      requests.filter((request) => request.method === VERSIONED_METHOD.textReadBlob),
    ).toHaveLength(1);
  });

  it("consumes the matching out-of-band blob for an over-cap binary read", async () => {
    const bytes = new Uint8Array([0, 255, 17, 42, 99]);
    const sha256 = "a".repeat(64);
    const requests: Request[] = [];
    const blobHandlers = new Set<Parameters<NonNullable<MinimalDaemonClient["onBlob"]>>[0]>();
    const client: MinimalDaemonClient = {
      close: () => undefined,
      helloAck: { capabilities: ["blobs"] },
      onBlob(handler) {
        blobHandlers.add(handler);
        return () => blobHandlers.delete(handler);
      },
      async sendRequest(request): Promise<Response> {
        requests.push(request);
        if (request.method === VERSIONED_METHOD.binaryRead) {
          return {
            id: request.id,
            result: {
              objectId: "object",
              sha256,
              byteLength: bytes.byteLength,
              bytesBase64: null,
              inbandLimitBytes: 48 * 1024,
            },
          };
        }
        for (const handler of blobHandlers) {
          handler({
            requestId: request.id + 100,
            streamId: 999,
            totalBytes: 1,
            sha256,
            bytes: new Uint8Array([7]),
          });
          handler({
            requestId: request.id,
            streamId: request.id,
            totalBytes: bytes.byteLength,
            sha256,
            bytes,
          });
        }
        return {
          id: request.id,
          result: {
            bytesBase64: null,
            byteLength: bytes.byteLength,
            inbandLimitBytes: 48 * 1024,
          },
        };
      },
    };
    const adapter = new VersionedLiveAdapter(client, WORKSPACE, {
      workspaceId: WORKSPACE,
    });

    await expect(
      adapter.readBinaryFile({
        workspaceId: WORKSPACE,
        versionId: "main",
        path: "large.bin",
      }),
    ).resolves.toEqual(bytes);
    expect(requests.map((request) => request.method)).toEqual([
      VERSIONED_METHOD.binaryRead,
      VERSIONED_METHOD.binaryReadBlob,
    ]);
    expect(blobHandlers.size).toBe(0);
  });

  it("round-trips a BOM-prefixed over-cap text body exactly", async () => {
    const text = `\uFEFF${"x".repeat(128 * 1024 + 1)}`;
    const bytes = new TextEncoder().encode(text);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const requests: Request[] = [];
    const blobHandlers = new Set<Parameters<NonNullable<MinimalDaemonClient["onBlob"]>>[0]>();
    const client: MinimalDaemonClient = {
      close: () => undefined,
      helloAck: { capabilities: ["blobs"] },
      onBlob(handler) {
        blobHandlers.add(handler);
        return () => blobHandlers.delete(handler);
      },
      async sendRequest(request): Promise<Response> {
        requests.push(request);
        if (request.method === VERSIONED_METHOD.textRead) {
          return {
            id: request.id,
            result: {
              workspaceId: WORKSPACE,
              versionId: "main",
              objectId: "object",
              path: "large.md",
              contentKind: "text",
              text: null,
              sha256,
              blobSha256: sha256,
              byteLength: bytes.byteLength,
              updatedAtMs: 1,
              latestMomentId: "moment",
              metadataOrigin: "api",
              inbandLimitBytes: 128 * 1024,
            },
          };
        }
        for (const handler of blobHandlers) {
          handler({
            requestId: request.id,
            streamId: request.id,
            totalBytes: bytes.byteLength,
            sha256,
            bytes,
          });
        }
        return {
          id: request.id,
          result: {
            bytesBase64: null,
            byteLength: bytes.byteLength,
            inbandLimitBytes: 48 * 1024,
          },
        };
      },
    };
    const adapter = new VersionedLiveAdapter(client, WORKSPACE, {
      workspaceId: WORKSPACE,
    });

    const read = await adapter.readTextFile({
      workspaceId: WORKSPACE,
      versionId: "main",
      path: "large.md",
    });
    const hydratedText = read?.text;
    expect(typeof hydratedText).toBe("string");
    if (typeof hydratedText !== "string") throw new Error("missing hydrated text");

    expect(hydratedText.charCodeAt(0)).toBe(0xfeff);
    expect(createHash("sha256").update(hydratedText).digest("hex")).toBe(sha256);
    expect(read).not.toHaveProperty("inbandLimitBytes");
    expect(requests.map((request) => request.method)).toEqual([
      VERSIONED_METHOD.textRead,
      VERSIONED_METHOD.textReadBlob,
    ]);
    expect(blobHandlers.size).toBe(0);
  });

  it("correlates concurrent blob reads across adapters sharing a transport", async () => {
    const blobHandlers = new Set<Parameters<NonNullable<MinimalDaemonClient["onBlob"]>>[0]>();
    const pending: Array<{
      request: Request;
      resolve: (response: Response) => void;
    }> = [];
    const client: MinimalDaemonClient = {
      close: () => undefined,
      helloAck: { capabilities: ["blobs"] },
      onBlob(handler) {
        blobHandlers.add(handler);
        return () => blobHandlers.delete(handler);
      },
      sendRequest(request): Promise<Response> {
        return new Promise((resolve) => {
          pending.push({ request, resolve });
          if (pending.length !== 2) return;
          for (const entry of pending) {
            const sha256 = (entry.request.params as { sha256: string }).sha256;
            const bytes = new Uint8Array([sha256 === "a".repeat(64) ? 1 : 2]);
            for (const handler of blobHandlers) {
              handler({
                requestId: entry.request.id,
                streamId: entry.request.id,
                totalBytes: bytes.byteLength,
                sha256,
                bytes,
              });
            }
          }
          for (const entry of pending) {
            entry.resolve({
              id: entry.request.id,
              result: {
                bytesBase64: null,
                byteLength: 1,
                inbandLimitBytes: 48 * 1024,
              },
            });
          }
        });
      },
    };
    const first = new VersionedLiveAdapter(client, WORKSPACE, {
      workspaceId: WORKSPACE,
    });
    const second = new VersionedLiveAdapter(client, WORKSPACE, {
      workspaceId: WORKSPACE,
    });

    await expect(
      Promise.all([
        first.readBinaryBlob({
          workspaceId: WORKSPACE,
          sha256: "a".repeat(64),
        }),
        second.readBinaryBlob({
          workspaceId: WORKSPACE,
          sha256: "b".repeat(64),
        }),
      ]),
    ).resolves.toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    expect(new Set(pending.map(({ request }) => request.id)).size).toBe(2);
    expect(blobHandlers.size).toBe(0);
  });

  it("forwards metadata for every secret mutation, including restore", async () => {
    const requests: Request[] = [];
    const client: MinimalDaemonClient = {
      close: () => undefined,
      async sendRequest(request): Promise<Response> {
        requests.push(request);
        if (request.method === VERSIONED_METHOD.secretsMomentsGet) {
          return {
            id: request.id,
            result: {
              id: "secret-moment",
              workspaceId: WORKSPACE,
              versionId: "main",
              path: ".env",
              recordedAtMs: 1,
              operation: "write",
              metadata: {
                origin: "api",
                summary: null,
                correlationId: null,
              },
              momentOrder: 1,
              protected: true,
            },
          };
        }
        throw SENTINEL;
      },
    };
    const adapter = new VersionedLiveAdapter(client, WORKSPACE, { workspaceId: "workspace" });

    await expect(
      adapter.writeSecretFile({
        workspaceId: "workspace",
        versionId: "main",
        path: ".env",
        text: "TOKEN=value",
        metadata: { origin: "api", summary: "Set token" },
      }),
    ).rejects.toBe(SENTINEL);
    expect(requests.at(-1)).toMatchObject({
      method: VERSIONED_METHOD.secretsWrite,
      params: { summary: "Set token" },
    });
    await expect(
      adapter.deleteSecretFile({
        workspaceId: "workspace",
        versionId: "main",
        path: ".env",
        metadata: { origin: "api", correlationId: "operation-1" },
      }),
    ).rejects.toBe(SENTINEL);
    expect(requests.at(-1)).toMatchObject({
      method: VERSIONED_METHOD.secretsDelete,
      params: { correlationId: "operation-1" },
    });
    await expect(
      adapter.restoreSecretFileToBeforeMoment({
        workspaceId: "workspace",
        momentId: "secret-moment",
        metadata: {
          origin: "restore",
          summary: "Undo secret change",
          correlationId: "operation-restore",
        },
      }),
    ).rejects.toBe(SENTINEL);
    expect(requests.at(-1)).toMatchObject({
      method: VERSIONED_METHOD.secretsRestore,
      params: {
        path: ".env",
        beforeMomentId: "secret-moment",
        origin: "restore",
        summary: "Undo secret change",
        correlationId: "operation-restore",
      },
    });

    await expect(
      adapter.applySecretFileFromVersion({
        workspaceId: "workspace",
        sourceVersionId: "source",
        targetVersionId: "target",
        path: ".env",
        metadata: {
          origin: "sync",
          summary: "Apply source secret",
          correlationId: "operation-2",
        },
      }),
    ).rejects.toBe(SENTINEL);
    expect(requests.at(-1)).toMatchObject({
      method: VERSIONED_METHOD.secretsApply,
      params: {
        origin: "sync",
        summary: "Apply source secret",
        correlationId: "operation-2",
      },
    });
  });

  it.each(WORKSPACE_DECODER_CASES)(
    "strictly decodes $method and rejects malformed or unknown fields",
    ({ method, valid }) => {
      expect(() => decodeWorkspaceResult(method as never, valid)).not.toThrow();
      expect(() => decodeWorkspaceResult(method as never, { unexpected: true })).toThrow(
        ProtocolShapeError,
      );
    },
  );

  it("refuses local author controls and byte budgets before rename, delete, or rollback", async () => {
    const loopback = new VersionedLoopbackEngine();
    const adapter = new VersionedLiveAdapter(
      {
        sendRequest: (request) => loopback.sendRequest(request),
        close: () => undefined,
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    const main = await adapter.ensureMainVersion({ workspaceId: WORKSPACE });
    const input = { workspaceId: WORKSPACE, versionId: main.id, path: "a.txt" };
    const seed = await adapter.writeTextFile({
      ...input,
      text: "kept",
      metadata: { origin: "api" },
    });
    const valid = { kind: "agent" as const, agentId: "agent", onBehalfOf: "person" };
    const invalid = [
      { ...valid, agentId: "é".repeat(257) },
      { ...valid, onBehalfOf: "x".repeat(513) },
      { ...valid, agentRunId: "x".repeat(513) },
      { ...valid, agentId: "agent\n" },
      { ...valid, onBehalfOf: "person\u0085" },
      { ...valid, name: "agent\u009f" },
      { ...valid, name: "x".repeat(128 * 1024) },
    ];
    for (const author of invalid) {
      await expect(
        adapter.renameTextFile({
          ...input,
          fromPath: input.path,
          toPath: "b.txt",
          metadata: { origin: "api" },
          author,
        }),
      ).rejects.toThrow("invalid-metadata");
      await expect(
        adapter.deleteTextFile({ ...input, metadata: { origin: "api" }, author }),
      ).rejects.toThrow("invalid-metadata");
      await expect(
        adapter.rollbackTextFileMutation({
          ...input,
          mutationMomentId: seed.moment.momentId,
          origin: "api",
          author,
        }),
      ).rejects.toThrow("invalid-metadata");
    }
    expect((await adapter.readTextFile(input))?.text).toBe("kept");
    expect((await adapter.listMoments({ workspaceId: WORKSPACE })).moments).toHaveLength(1);
    const moved = await adapter.renameTextFile({
      ...input,
      fromPath: input.path,
      toPath: "b.txt",
      metadata: { origin: "api" },
      author: { ...valid, agentId: "é".repeat(256) },
    });
    expect(moved.moment.authors).toEqual([{ ...valid, agentId: "é".repeat(256) }]);
  });
});

describe("readTextFile with maxBytes", () => {
  it("answers a larger out-of-band file's metadata without fetching its body", async () => {
    const loopback = new VersionedLoopbackEngine();
    const text = "a".repeat(200 * 1024);
    loopback.seedTextFile({ workspace: WORKSPACE, path: "big.txt", text });
    loopback.seedTextFile({ workspace: WORKSPACE, path: "small.txt", text: "small" });
    const methods: string[] = [];
    const adapter = new VersionedLiveAdapter(
      {
        sendRequest: (request) => {
          methods.push(request.method);
          return loopback.sendRequest(request);
        },
        close: () => undefined,
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    const main = await adapter.getMainVersion({ workspaceId: WORKSPACE });
    const big = await adapter.readTextFile({
      workspaceId: WORKSPACE,
      versionId: main!.id,
      path: "big.txt",
      maxBytes: 150 * 1024,
    });
    expect(big).toMatchObject({ contentKind: "text", text: null, byteLength: text.length });
    expect(
      (
        await adapter.readTextFile({
          workspaceId: WORKSPACE,
          versionId: main!.id,
          path: "small.txt",
          maxBytes: 150 * 1024,
        })
      )?.text,
    ).toBe("small");
    expect(methods).not.toContain(VERSIONED_METHOD.textReadBlob);
  });
});

describe("listTextFileMetadata under a folder", () => {
  const row = (path: string) => ({
    path,
    objectId: path,
    contentKind: "text",
    sha256: "a".repeat(64),
    byteLength: 1,
    binarySha256: null,
    updatedAtMs: 1,
    latestMomentId: "moment",
    metadataOrigin: "api",
    hasYdocMarker: false,
  });
  it("starts after the folder and stops at the first path past it", async () => {
    const paths = [
      "app.txt",
      "app/a.html",
      "app/b/c.css",
      "app/d.js",
      "app0/x.js",
      "zeta.md",
    ].sort();
    const requests: Array<Record<string, unknown>> = [];
    const adapter = new VersionedLiveAdapter(
      {
        close() {},
        async sendRequest(request: Request): Promise<Response> {
          const params = request.params as Record<string, unknown>;
          requests.push(params);
          const rest = paths.filter((path) => path > String(params.afterPath ?? ""));
          // Two rows a page, so the folder spans a page boundary.
          const files = rest.slice(0, 2).map(row);
          return {
            id: request.id,
            result: { files, nextAfterPath: rest.length > 2 ? files.at(-1)!.path : null },
          };
        },
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    const files = await adapter.listTextFileMetadata({
      workspaceId: WORKSPACE,
      versionId: "main",
      under: "app",
    });
    expect(files.map((file) => file.path)).toEqual(["app/a.html", "app/b/c.css", "app/d.js"]);
    expect(requests.map((request) => request.afterPath)).toEqual(["app/", "app/b/c.css"]);
  });
});

describe("shared file update states", () => {
  it("looks up only recorded outboxes, batching at the wire limit", async () => {
    const requests: string[] = [];
    const draft = (path: string, nativeUnsettled: boolean, pendingBytes = 0) => ({
      binding: {
        workspaceId: WORKSPACE,
        mainVersionId: "main",
        objectId: path,
        lineageClaimId: "a".repeat(64),
        currentPath: path,
        selectorPaths: [path],
        restoreFenceGeneration: 0,
      },
      relayDatabaseNamespace: "relay",
      revision: 1,
      acceptedCursor: 1,
      nativeHeadSequence: 2,
      nativeUnsettled,
      outboxId: pendingBytes ? "outbox" : null,
      pendingBytes,
      state: pendingBytes ? "active" : null,
    });
    const writes = Array.from({ length: 65 }, (_, sequence) => ({
      outboxId: `outbox-${sequence}`,
      appendKey: `write-${sequence}`,
      binding: draft("renamed.md", false).binding,
      nativeHeadSequence: 2,
    }));
    const adapter = new VersionedLiveAdapter(
      {
        close() {},
        async sendRequest(request: Request): Promise<Response> {
          requests.push(request.method);
          if (request.method !== "ydoc.ownerDelivery.listDrafts")
            throw new Error("ydoc-session-busy");
          const params = request.params as Record<string, unknown>;
          expect(params.limit).toBe(64);
          const batch = params.writes as typeof writes;
          expect(batch.length).toBeLessThanOrEqual(64);
          expect(
            batch.every(
              (write) =>
                writes.includes(write) ||
                writes.some((original) => original.outboxId === write.outboxId),
            ),
          ).toBe(true);
          return {
            id: request.id,
            result: {
              states: batch.map((write) => (write.appendKey === "write-1" ? "absent" : "pending")),
            },
          };
        },
      },
      WORKSPACE,
      { workspaceId: WORKSPACE },
    );
    const expected = Array(65).fill("pending");
    expected[1] = "absent";
    expect(await adapter.sharedFileUpdateStates(writes)).toEqual(expected);
    expect(requests).toEqual(Array(2).fill("ydoc.ownerDelivery.listDrafts"));
  });
});

describe("outage typing recovery import", () => {
  const checkpoint = {
    versionId: "main",
    objectId: "object",
    path: "note.md",
    expectedClaimId: "claim",
    expectedStateVectorSha256: "a".repeat(64),
    expectedDiskSha256: "b".repeat(64),
    admittedBaseBase64: "AAA=",
    stateBase64: "AAA=",
    text: "kept typing",
    updates: [
      {
        requestId: "original",
        updateBase64: "AAA=",
        actorOriginId: "person",
        attribution: { actorKind: "human" as const, onBehalfOf: "person", depth: 0 },
      },
    ],
  };
  it("preserves original requests and authors for each committed reply", async () => {
    for (const outcome of ["replayed", "covered", "imported"]) {
      const reply = {
        committed: true,
        outcome,
        momentId: outcome === "imported" ? "recovery-moment" : null,
      };
      const adapter = new VersionedLiveAdapter(
        {
          close() {},
          async sendRequest(request: Request): Promise<Response> {
            expect(request.method).toBe("capture.importRecovery");
            expect(request.workspace).toBe(WORKSPACE);
            expect(request.params).toEqual(checkpoint);
            return { id: request.id, result: reply };
          },
        },
        WORKSPACE,
        { workspaceId: WORKSPACE },
      );
      expect(await adapter.importRecovery(checkpoint)).toEqual(reply);
    }
  });
});
