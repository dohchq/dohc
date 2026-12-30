import { LET_GO, NothingSent } from "../ipc/changeAccount";
import { describe, expect, it, vi } from "vitest";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { datasetColumnFields, type DatasetDefinition } from "@dohc/security-contract/dataset";
import {
  createRemoteDatasetData,
  createDatasetAuthorityRouter,
  onServer,
  resolveRemoteDatasetRevision,
  routeEachDataset,
} from "./remoteDataset";
import { letGoOf } from "./offlineCollectionWrites";
import { createRelayShareJson } from "./relayShareJson";
import { createRelayShareResponses } from "./relayShareResponses";
import { discardStagedServerMigration } from "./collectionsHome";
import type { OwnerDatasetData } from "./remoteDataset";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Responses",
  schemaPath: "private/schema.sql",
  operationsPath: "private/actions.js",
  tables: [
    {
      tableId: id(2),
      name: "Responses",
      sqlName: "responses",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
      ],
    },
  ],
  operations: [
    {
      operationId: id(4),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3)],
    },
  ],
};
const revision = describeDatasetRevision({
  definition,
  revision: 1,
  schemaSql: "SQL",
  operationSource: "RULES",
});
const approved = {
  revision,
  schemaSql: "SQL",
  operationSource: "RULES",
  active: true,
  cursor: {
    workspaceId: "workspace",
    datasetId: id(1),
    hostEpoch: "epoch",
    approvedRevisionHash: revision.revisionSha256,
    revision: 0,
    digest: "0".repeat(64),
  },
  checkpointSha256: "2".repeat(64),
};
const description = {
  datasetId: id(1),
  name: "Responses",
  revision: 1,
  revisionSha256: revision.revisionSha256,
  tables: definition.tables.map((table) => ({
    tableId: table.tableId,
    name: table.name,
    fields: datasetColumnFields(table).map(({ sqlColumn: _, ...field }) => field),
  })),
  operations: definition.operations,
};
const invocation = {
  datasetId: id(1),
  revision: 1,
  revisionSha256: revision.revisionSha256,
  operationId: id(4),
  input: {},
  idempotencyKey: "retry",
};
function fixture(shareId?: string) {
  const credentials = {
    serverUrl: "https://account.example",
    relayUrl: "https://relay.example",
    userId: "owner",
    token: "test-only",
    email: "owner@example.test",
  };
  const controller = new AbortController();
  let generation = 1;
  const relay = vi.fn(
    async (_auth: typeof credentials, path: string, _init: RequestInit): Promise<unknown> => {
      if (path.endsWith("/artifacts")) return structuredClone(approved);
      if (path.endsWith("/invoke")) return { result: [], revision: 3, replayed: false };
      if (path.endsWith(id(1))) return description;
      return { datasets: [description], nextCursor: null };
    },
  );
  const session = {
    workspaceId: "workspace",
    ...(shareId === undefined ? {} : { shareId }),
    credentials,
    credentialGeneration: generation,
    currentCredentialGeneration: () => generation,
    relayJson: relay,
  };
  const server = {
    credentials,
    data: (signal: AbortSignal, assertCurrent: () => void) =>
      createRemoteDatasetData({ ...session, signal, assertCurrent }),
  };
  const data = server.data(controller.signal, () => {});
  return {
    data,
    server,
    relay,
    controller,
    switchCredential() {
      generation++;
    },
  };
}

describe("remote Collection authority", () => {
  it.each(["caller", "session"])("cancels an in-flight request with its %s", async (source) => {
    const f = fixture();
    const caller = new AbortController();
    const request = f.data.invoke({ ...invocation, signal: caller.signal });
    const sent = f.relay.mock.calls[0]![2].signal;
    const reason = new Error("Cancelled");
    (source === "caller" ? caller : f.controller).abort(reason);
    expect(sent?.reason).toBe(reason);
    await expect(request).rejects.toBe(reason);
  });

  it("sends explicit false and zero page options and keeps the list limit", async () => {
    const f = fixture();
    await f.data.list({ includeArchived: false });
    expect(f.relay.mock.lastCall![1]).toBe("/sync/workspace/datasets?includeArchived=false");
    f.relay.mockResolvedValueOnce({ datasetId: id(1), entries: [], nextAfter: null });
    await f.data.pendingAttempts({ datasetId: id(1), after: 0, limit: 20 });
    expect(f.relay.mock.lastCall![1]).toMatch(/\/pending-attempts\?after=0&limit=20$/);
    await expect(f.data.list({ limit: 101 })).rejects.toThrow();
    expect(f.relay).toHaveBeenCalledTimes(2);
  });

  it("releases a cancelled review's copy only in its original workspace and server session", async () => {
    const f = fixture();
    const attachmentId = Symbol();
    const lifetime = new AbortController();
    const operation = {
      workspace: {
        attachmentId,
        remote: { serverUrl: f.server.credentials.serverUrl, ownerUserId: "owner" },
      },
      signal: lifetime.signal,
      assertCurrent() {},
    };
    const candidate = {
      workspaceId: "workspace",
      datasetId: id(1),
      candidateId: id(9),
      signal: f.controller.signal,
    };
    f.controller.abort(new Error("Review cancelled"));
    await expect(f.data.discardMigrationCandidate(candidate)).rejects.toThrow("Review cancelled");
    const discard = () =>
      discardStagedServerMigration(f.server, attachmentId, operation, candidate);
    f.relay.mockResolvedValue({ discarded: true });
    await discard();
    const [, path, request] = f.relay.mock.calls[0]!;
    expect(path).toBe(`/sync/workspace/datasets/${id(1)}/discard-migration`);
    expect(JSON.parse(String(request.body))).toEqual({ candidateId: candidate.candidateId });
    expect(request.signal?.aborted).toBe(false);
    operation.workspace.attachmentId = Symbol();
    await expect(discard()).rejects.toThrow(/workspace changed/);
    operation.workspace.attachmentId = attachmentId;
    operation.workspace.remote.ownerUserId = "another owner";
    await expect(discard()).rejects.toThrow(/workspace changed/);
    operation.workspace.remote.ownerUserId = "owner";
    lifetime.abort(new Error("Workspace closed"));
    await expect(discard()).rejects.toThrow("Workspace closed");
    operation.signal = new AbortController().signal;
    f.switchCredential();
    await expect(discard()).rejects.toThrow(/session changed/);
    expect(f.relay).toHaveBeenCalledTimes(1);
  });

  it("never asks a server for the tables of its changes, which an older one would refuse", async () => {
    const f = fixture();
    f.relay.mockResolvedValueOnce({
      datasetId: id(1),
      headRevision: 0,
      entries: [],
      nextBeforeRevision: null,
    });
    await f.data.history({ datasetId: id(1), limit: 50, tables: true });
    expect(f.relay.mock.lastCall![1]).toMatch(/\/history\?limit=50$/);
    expect(new Headers(f.relay.mock.lastCall![2].headers).get("x-dohc-history-snapshot")).toBe("1");
  });

  it("keeps the owner's History proof beside the unmodified input when catching up a copy", async () => {
    const f = fixture();
    const historyUndo = { revision: 42, digest: "e".repeat(64) };
    await f.data.invoke({ ...invocation, after: approved.cursor, historyUndo });
    const sent = f.relay.mock.lastCall![2];
    expect(JSON.parse(String(sent.body))).toMatchObject({ historyUndo, revision: 1, input: {} });
    expect(new Headers(sent.headers).get("x-dohc-history-snapshot")).toBe("1");
    const shared = fixture("share");
    await expect(shared.data.invoke({ ...invocation, historyUndo })).rejects.toThrow(/owner/);
    expect(shared.relay).not.toHaveBeenCalled();
  });

  it("sends Undo once with both keys for owners and named guests and distinguishes a strict older server from a lost reply", async () => {
    const undo = { ...invocation, undoOf: id(9), input: { id: "B19", expectedVersion: 2 } };
    const { datasetId, ...body } = undo;
    for (const shareId of [undefined, "share"]) {
      const f = fixture(shareId);
      await f.data.invoke({ ...undo, after: approved.cursor });
      const [, path, sent] = f.relay.mock.calls[0]!;
      expect(path).toBe(
        `/sync/${shareId ? "shares/share" : "workspace"}/datasets/${datasetId}/invoke`,
      );
      expect(JSON.parse(String(sent.body))).toEqual(body);
      await expect(f.data.invoke({ ...undo, agent: { depth: 0 } })).rejects.toThrow();
      await expect(f.data.invoke({ ...undo, approved: true })).rejects.toThrow();
      expect(f.relay).toHaveBeenCalledOnce();
      const reply = (body: object, status = 400) =>
        f.relay.mockImplementationOnce(
          createRelayShareJson(
            createRelayShareResponses({
              fetch: async () => Response.json(body, { status }),
              unauthorized: async () => false,
              sessionEnded: () => false,
            }),
          ),
        );
      const strict = { ok: false, code: "bad_request", error: "Invalid dataset request." };
      reply(strict);
      await expect(f.data.invoke(undo)).rejects.toMatchObject({
        refusal: { code: "undo_unsupported", message: expect.stringMatching(/update.*server/i) },
      });
      expect(f.relay).toHaveBeenCalledTimes(2);
      reply(strict);
      await expect(f.data.invoke(invocation)).rejects.toMatchObject({
        status: 400,
        message: strict.error,
      });
      for (const body of [{ error: strict.error }, { ...strict, code: "proxy" }]) {
        reply(body);
        await expect(f.data.invoke(undo)).rejects.toMatchObject({
          status: 400,
          message: strict.error,
        });
      }
      const refusal = { code: "stale_record", message: "This record changed." };
      reply(refusal, 409);
      await expect(f.data.invoke(undo)).rejects.toMatchObject({ refusal });
      for (const error of [
        new TypeError("fetch failed"),
        new Error("Invalid dataset request."),
        Object.assign(new Error("Invalid dataset request."), { status: 503 }),
        Object.assign(new Error("Bad response"), { status: 400 }),
      ]) {
        f.relay.mockRejectedValueOnce(error);
        await expect(f.data.invoke(undo)).rejects.toBe(error);
      }
      expect(f.relay).toHaveBeenCalledTimes(10);
    }
  });

  it("sends the owner's agent with a change it makes, for the server to record", async () => {
    const f = fixture();
    await f.data.invoke({
      ...invocation,
      datasetId: id(1),
      agent: { depth: 1, agentId: "a", approvalAgent: { kind: "agent", depth: 1 } as never },
    });
    expect(JSON.parse(String(f.relay.mock.calls.at(-1)![2].body)).agent).toEqual({
      depth: 1,
      agentId: "a",
    });
    await f.data.invoke({ ...invocation, datasetId: id(1) });
    expect(JSON.parse(String(f.relay.mock.calls.at(-1)![2].body))).not.toHaveProperty("agent");
  });

  it("sends no change that a window let go of while its Collection's copy opened", async () => {
    const f = fixture(),
      discarded = { ...invocation, idempotencyKey: crypto.randomUUID() };
    const home = routeEachDataset(async () => {
      letGoOf([discarded.idempotencyKey]);
      return f.data;
    }, f.data.list);
    await expect(home.invoke(discarded)).rejects.toEqual(new NothingSent(LET_GO));
    await expect(home.invoke(discarded)).rejects.toBeInstanceOf(NothingSent);
    expect(f.relay).not.toHaveBeenCalled();
    await home.invoke(invocation);
    expect(f.relay).toHaveBeenCalledOnce();
  });
  const batch = {
    datasetId: id(1),
    revision: 1,
    revisionSha256: revision.revisionSha256,
    operationId: id(4),
    rows: ["a", "b", "c", "d"].map((key) => ({ input: { key }, idempotencyKey: key })),
  };
  it("saves many records in one request, and reports a lost reply as an error to retry", async () => {
    const f = fixture();
    const rows = [
      { kind: "saved", result: { id: "1" }, revision: 1, replayed: false },
      { kind: "refused", code: "full", message: "Full." },
      { kind: "failed", message: "Storage is full." },
      { kind: "not_run" },
    ];
    f.relay.mockResolvedValueOnce({ rows });
    expect(await f.data.invokeMany({ ...batch, agent: { depth: 1 } as never })).toMatchObject({
      rows,
      place: { kind: "server" },
    });
    const [, path, init] = f.relay.mock.calls.at(-1)!;
    expect(path).toMatch(/\/invoke-many$/);
    expect(JSON.parse(String(init.body))).toEqual({
      revision: 1,
      revisionSha256: revision.revisionSha256,
      operationId: id(4),
      rows: batch.rows,
      agent: { depth: 1 },
    });
    f.relay.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(f.data.invokeMany(batch)).rejects.toThrow("fetch failed");
    expect(f.relay).toHaveBeenCalledTimes(2);
  });
  it("saves many records only in a workspace you own", async () => {
    const f = fixture("share");
    await expect(f.data.invokeMany(batch)).rejects.toThrow("Open the original workspace");
    expect(f.relay).not.toHaveBeenCalled();
  });
  it("saves records one at a time, with the same keys, on a server from before it took many", async () => {
    const f = fixture();
    const sent: string[] = [];
    f.relay.mockImplementation(async (_auth, path, init) => {
      if (path.endsWith("/invoke-many"))
        throw Object.assign(new Error("not found"), { status: 404 });
      const { idempotencyKey } = JSON.parse(String(init.body));
      sent.push(idempotencyKey);
      if (idempotencyKey === "b")
        throw new AppBackendRuntimeError({ code: "full", message: "Full." });
      if (idempotencyKey === "c") throw new TypeError("fetch failed");
      return { result: { id: "1" }, revision: 1, replayed: false };
    });
    expect((await f.data.invokeMany(batch)).rows).toEqual([
      { kind: "saved", result: { id: "1" }, revision: 1, replayed: false },
      { kind: "refused", code: "full", message: "Full." },
      { kind: "uncertain", message: "fetch failed" },
      { kind: "not_run" },
    ]);
    expect(sent).toEqual(["a", "b", "c"]);
  });
  it("sends captured migration bytes and approves the resulting candidate", async () => {
    const f = fixture();
    const next = describeDatasetRevision({
      definition: { ...definition, name: "Renamed" },
      revision: 2,
      schemaSql: "SQL",
      operationSource: "RULES",
    });
    const value = {
      workspaceId: "workspace",
      revision: next,
      schemaSql: "SQL",
      operationSource: "RULES",
      migrationSql: "SELECT 1;",
      expected: approved.cursor,
    };
    const committed = {
      revision: next,
      cursor: {
        ...approved.cursor,
        approvedRevisionHash: next.revisionSha256,
        revision: 1,
        digest: "a".repeat(64),
      },
    };
    const candidate = {
      candidateId: id(9),
      expected: approved.cursor,
      approvedRevisionHash: next.revisionSha256,
      checkpointSha256: "f".repeat(64),
      changeSha256: "d".repeat(64),
      expiresAtMs: Date.now() + 10000,
      preview: { tables: [], firstPage: { changes: [], nextCursor: null } },
    };
    f.relay.mockResolvedValue(candidate);
    expect(await f.data.prepareMigrationCandidate(value)).toEqual(candidate);
    expect(f.relay.mock.calls.at(-1)![1]).toBe(
      `/sync/workspace/datasets/${id(1)}/prepare-migration`,
    );
    expect(JSON.parse(String(f.relay.mock.calls.at(-1)![2].body))).toEqual({
      revision: next,
      schemaSql: "SQL",
      operationSource: "RULES",
      migrationSql: "SELECT 1;",
      expected: approved.cursor,
    });
    for (const patch of [
      { hostEpoch: "other" },
      { datasetId: id(9) },
      { revision: 7 },
      { approvedRevisionHash: next.revisionSha256 },
    ]) {
      f.relay.mockResolvedValue({ ...candidate, expected: { ...candidate.expected, ...patch } });
      await expect(f.data.prepareMigrationCandidate(value)).rejects.toThrow(
        /different Collection review/,
      );
    }
    const approval = {
      workspaceId: "workspace",
      datasetId: id(1),
      candidateId: candidate.candidateId,
      checkpointSha256: candidate.checkpointSha256,
    };
    f.relay.mockResolvedValue(committed);
    expect(await f.data.approveMigrationCandidate(approval)).toEqual(committed);
    expect(f.relay.mock.calls.at(-1)![1]).toBe(
      `/sync/workspace/datasets/${id(1)}/approve-migration`,
    );
    for (const patch of [{ datasetId: id(9) }, { approvedRevisionHash: revision.revisionSha256 }]) {
      f.relay.mockResolvedValue({ ...committed, cursor: { ...committed.cursor, ...patch } });
      await expect(f.data.approveMigrationCandidate(approval)).rejects.toThrow(/did not confirm/);
    }
  });

  it("pins explicit data grants and can remove a stored principal after its source share ends", async () => {
    const f = fixture(),
      grant = {
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(4)],
        discover: true,
      };
    f.relay.mockResolvedValueOnce({ ok: true });
    await f.data.setGrant!({
      action: "setGrant",
      workspaceId: "workspace",
      datasetId: id(1),
      grantId: "accepted-share",
      grant,
    });
    expect(f.relay.mock.calls.at(-1)![1]).toBe(`/sync/workspace/datasets/${id(1)}/grants`);
    expect(JSON.parse(String(f.relay.mock.calls.at(-1)![2].body))).toEqual({
      grantId: "accepted-share",
      grant,
    });
    f.relay.mockResolvedValueOnce({
      // An older server still sends its members' defaults.
      defaults: null,
      permissions: [
        { kind: "data", principal: "stored-principal", current: false, metadata: grant },
      ],
      nextCursor: null,
    });
    expect(
      (
        await f.data.permissions!({
          action: "permissions",
          workspaceId: "workspace",
          datasetId: id(1),
        })
      ).permissions[0]?.current,
    ).toBe(false);
    f.relay.mockResolvedValueOnce({ ok: true });
    await f.data.setGrant!({
      action: "removeGrant",
      workspaceId: "workspace",
      datasetId: id(1),
      principalKey: "stored-principal",
    });
    expect(JSON.parse(String(f.relay.mock.calls.at(-1)![2].body))).toEqual({
      principalKey: "stored-principal",
      grant: null,
    });
  });
  it("preserves offline failure and refuses an unapproved or changed remote revision", async () => {
    const f = fixture();
    f.relay.mockRejectedValueOnce(Error("offline"));
    await expect(f.data.invoke(invocation)).rejects.toThrow("offline");
    f.relay.mockResolvedValue({ ...approved, active: false });
    await expect(
      resolveRemoteDatasetRevision(f.data, {
        kind: "dataset",
        ...invocation,
        operationIds: [id(4)],
      }),
    ).rejects.toThrow(/rules changed/);
  });
});

it("tells a page the Collection is on a server, and refuses a change the page would have kept nowhere", async () => {
  const f = fixture();
  const data = onServer(f.data, "relay.example");
  expect(await data.inspect!(id(1))).toMatchObject({
    dataset: { datasetId: id(1) },
    place: { kind: "server", host: "relay.example" },
  });
  const invokes = () => f.relay.mock.calls.filter(([, path]) => path.endsWith("/invoke"));
  const refused = await data
    .invoke({ ...invocation, signal: f.controller.signal, onlyHere: true })
    .catch((error: unknown) => error);
  expect(refused).toMatchObject({ code: "operation_refused", refusal: { code: "moved" } });
  expect(refused).toBeInstanceOf(NothingSent);
  expect(invokes()).toHaveLength(0);
  await data.invoke({ ...invocation, signal: f.controller.signal });
  expect(invokes()).toHaveLength(1);
});

it("checks the deletion review scope, token, acknowledgment and returned identity", async () => {
  const f = fixture(),
    preview = {
      cursor: approved.cursor,
      reviewToken: "c".repeat(64),
      name: "Responses",
      archived: false,
      generation: 0,
      reason: "",
      apps: [],
      nextCursor: null,
      irreversible: true,
    };
  f.relay.mockResolvedValue(preview);
  expect(await f.data.deletePreview({ datasetId: id(1), limit: 1 })).toEqual(preview);
  expect(f.relay.mock.calls.at(-1)![1]).toBe(
    `/sync/workspace/datasets/${id(1)}/delete-preview?limit=1`,
  );
  f.relay.mockResolvedValue({ ...preview, cursor: { ...approved.cursor, workspaceId: "other" } });
  await expect(f.data.deletePreview({ datasetId: id(1) })).rejects.toThrow();
  const value = {
    datasetId: id(1),
    expected: approved.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true as const,
  };
  f.relay.mockResolvedValue({ deleted: true, datasetId: id(1) });
  expect(await f.data.deleteDataset(value)).toEqual({ deleted: true, datasetId: id(1) });
  expect(JSON.parse(String(f.relay.mock.calls.at(-1)![2].body))).toEqual({
    expected: approved.cursor,
    reviewToken: preview.reviewToken,
    acknowledge: true,
  });
  const calls = f.relay.mock.calls.length;
  await expect(
    f.data.deleteDataset({ ...value, expected: { ...approved.cursor, datasetId: id(9) } }),
  ).rejects.toThrow();
  await expect(f.data.deleteDataset({ ...value, acknowledge: false as never })).rejects.toThrow();
  expect(f.relay).toHaveBeenCalledTimes(calls);
  f.relay.mockResolvedValue({ deleted: true, datasetId: id(9) });
  await expect(f.data.deleteDataset(value)).rejects.toThrow(/did not confirm/);
});
it("does not fall back to a transferred local dataset when deletion is unavailable remotely", async () => {
  const local = { deleteDataset: vi.fn(), deletePreview: vi.fn() } as unknown as OwnerDatasetData;
  const remote = {
    deleteDataset: vi.fn(async () => {
      throw Error("offline");
    }),
    deletePreview: vi.fn(async () => {
      throw Error("offline");
    }),
  } as unknown as OwnerDatasetData;
  const data = createDatasetAuthorityRouter(local, {
    status: async () =>
      ({ state: "imported", receipt: {}, targetOrigin: "https://relay" }) as never,
    marker: () => ({ state: "imported", receipt: {}, targetOrigin: "https://relay" }) as never,
    remote: async () => remote,
  });
  await expect(data.deletePreview({ datasetId: id(1) })).rejects.toThrow("offline");
  await expect(
    data.deleteDataset({
      datasetId: id(1),
      expected: approved.cursor,
      reviewToken: "c".repeat(64),
      acknowledge: true,
    }),
  ).rejects.toThrow("offline");
  expect(local.deletePreview).not.toHaveBeenCalled();
  expect(local.deleteDataset).not.toHaveBeenCalled();
});
