import * as datasetAuthorization from "@dohc/security-contract/dataset-authorization";
import * as datasetOperations from "@dohc/security-contract/dataset-operations";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "../workspaces/datasetGenerator";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  parseAppPublicationCandidate,
  APP_PUBLICATION_MAX_BLOB_BYTES,
  APP_PUBLICATION_MAX_REQUEST_BYTES,
} from "@dohc/security-contract/app-publication";
import { APP_PUBLICATION_LIMITS } from "../workspaces/ownerAppPublication";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { localOwnerCliCaller } from "./localOwnerAppPublication";
import {
  createOwnerAppPublicationHandler,
  publicationListUnavailable,
  registerOwnerAppPublicationIpc,
} from "./ownerAppPublicationIpc";
import { OwnerAppPublicationResult } from "./ownerAppPublicationContract";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const prepareInput = {
  action: "prepare",
  workspaceId: "w",
  appRoot: "app",
  shareId: "s",
  grantId: "g",
};
function harness() {
  const source = new Map<string, Uint8Array>([
    [
      "app/app.publish.json",
      Buffer.from(JSON.stringify({ entryPath: "index.js", inputs: ["index.js"], packageMap: {} })),
    ],
    ["app/index.js", Buffer.from("document.body.textContent='trip';")],
  ]);
  const controller = new AbortController();
  const workspace = { workspaceId: "w", shareView: undefined as unknown };
  let rendererGeneration = 1,
    credentialGeneration = 1,
    current = true,
    captures = 0;
  let beforeCapture: (count: number) => void = () => {};
  const requests: string[] = [];
  const adapter = sourceCaptureAdapter(source, {
    onRequest(method) {
      requests.push(method);
      if (method === "versionedText.captureSources") beforeCapture(++captures);
    },
  });
  const credentials = {
    serverUrl: "https://account.example",
    relayUrl: "https://relay.example",
    userId: "owner",
    token: "test-only",
    email: "owner@example.test",
  };
  const grant = {
    shareId: "s",
    grantId: "g",
    generation: 7,
    status: "active",
    revokedAtMs: null,
    selector: { paths: ["app"], versionId: null },
    createdAtMs: 1,
    lastUsedAtMs: null,
    url: null,
    urlIssuedAtMs: null,
    dependents: [],
    access: "view",
  };
  const publicationId = "a".repeat(64);
  const relay = vi.fn(
    async (
      _credentials: typeof credentials,
      path: string,
      init?: RequestInit,
    ): Promise<unknown> => {
      if (path.endsWith("/shares/links"))
        return {
          ok: true,
          supportedLinkAccess: ["view", "comment"],
          links: [grant],
          independentGrants: [],
        };
      if (path.endsWith("/withdraw"))
        return { publicationId, active: false, authorityRevision: 2, owner: { workspaceId: "w" } };
      if (path.includes("/app-publications?")) return { publications: [], nextCursor: null };
      const body = JSON.parse(String(init!.body));
      if (path.endsWith("/blobs/have")) return { ok: true, missing: body.sha256s };
      if (path.endsWith("/collection-approval"))
        return {
          publicationId,
          authorityRevision: body.expectedAuthorityRevision + 1,
          capability: body.capability,
        };
      if (body.expectedGrantGeneration !== grant.generation) throw new Error("grant conflict");
      return {
        publicationId,
        candidate: parseAppPublicationCandidate(body.candidate, APP_PUBLICATION_LIMITS),
        active: true,
        authorityRevision: 1,
        owner: {
          workspaceId: "w",
          shareId: body.shareId,
          grantId: body.grantId,
          generation: body.expectedGrantGeneration,
          ownerUserId: "owner",
        },
      };
    },
  );
  const relayOrUnavailable = vi.fn(
    async (
      relayCredentials: typeof credentials,
      path: string,
      init?: RequestInit,
    ): Promise<{ kind: "success"; body: unknown } | { kind: "unavailable" }> => ({
      kind: "success",
      body: await relay(relayCredentials, path, init),
    }),
  );
  const compile = vi.fn(compileClosedApp),
    upload = vi.fn(
      async (
        _credentials: typeof credentials,
        _workspaceId: string,
        _sha256: string,
        _bytes: Uint8Array,
        _signal: AbortSignal,
      ) => {},
    ),
    flush = vi.fn(async () => ({ deferredWrites: [] as string[] }));
  const remote = vi.fn(
    async (_workspace: typeof workspace, _options?: { allowPaused: boolean }) => ({
      credentials,
      credentialGeneration,
    }),
  );
  let handler!: (event: { sender: { id: number } }, payload: unknown) => unknown;
  const sharesChanged = vi.fn<(workspaceId: string) => void>();
  const shared = {
    sharesChanged,
    remoteForWorkspace: remote,
    currentCredentialGeneration: () => credentialGeneration,
    flushCapture: flush,
    withAdapter: async <T>(_workspace: unknown, work: (value: typeof adapter) => Promise<T>) =>
      work(adapter),
    compile,
    relayJson: relay,
    relayJsonOrUnavailable: relayOrUnavailable,
    upload,
  };
  const cli = createOwnerAppPublicationHandler({
    ...shared,
    callerKey: localOwnerCliCaller,
    withWorkspaceOperation: (_caller, _workspaceId, work) =>
      work({
        workspace,
        signal: controller.signal,
        scope: "cli",
        assertCurrent() {},
      }),
  });
  registerOwnerAppPublicationIpc({
    registerHandler(_channel, fn) {
      handler = fn;
    },
    assertTrustedSender(event: { sender: { id: number } }) {
      if (event.sender.id < 0) throw new Error("untrusted");
    },
    async withRendererWorkspaceOperation(_sender, _workspaceId, _message, work) {
      return work({
        workspace,
        signal: controller.signal,
        session: { generation: rendererGeneration },
        assertCurrent() {
          if (!current) throw new Error("retired");
        },
      });
    },
    ...shared,
  });
  const invoke = async (input: unknown, senderId = 1) =>
    OwnerAppPublicationResult.parse(await handler({ sender: { id: senderId } }, input));
  const prepare = async () => {
    const result = await invoke(prepareInput);
    if (result.kind !== "prepared") throw new Error("not prepared");
    return result;
  };
  const approve = (value: Awaited<ReturnType<typeof prepare>>, digest = value.candidateDigest) =>
    invoke({
      action: "approve",
      workspaceId: "w",
      approvalId: value.approvalId,
      candidateDigest: digest,
    });
  return {
    remote,
    source,
    grant,
    controller,
    workspace,
    requests,
    compile,
    upload,
    relay,
    relayOrUnavailable,
    flush,
    sharesChanged,
    invoke,
    cli,
    prepare,
    approve,
    setBeforeCapture(fn: typeof beforeCapture) {
      beforeCapture = fn;
    },
    retire() {
      current = false;
    },
    switchRenderer() {
      rendererGeneration++;
    },
    switchCredential() {
      credentialGeneration++;
    },
  };
}

const collection = {
  kind: "collection-create",
  collectionPath: "app/responses",
  allowedFields: ["name", "destination"],
  requiredFields: ["destination"],
  readFields: ["name", "destination"],
};
const collectionSchema =
  "fields:\n  name:\n    type: text\n  destination:\n    type: select\n    options: [Tokyo, Manila]\n";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function withDataset(h: ReturnType<typeof harness>, includeRead = false, customSchemaSql?: string) {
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
          {
            fieldId: id(3),
            name: "ID",
            sqlColumn: "id",
            type: "text",
            required: true,
            unique: true,
          },
          {
            fieldId: id(4),
            name: "Name",
            sqlColumn: "name",
            type: "text",
            required: true,
            unique: false,
          },
        ],
      },
    ],
    operations: [
      {
        operationId: id(5),
        name: "submit",
        label: "Submit",
        tableId: id(2),
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds: [id(4)],
      },
    ],
  };
  if (includeRead)
    definition.operations.push({
      operationId: id(6),
      name: "list",
      label: "List",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    });
  const schemaSql =
    customSchemaSql ?? (includeRead ? generateDatasetSchema(definition) : "PRIVATE_SQL");
  const operationSource = includeRead ? generateDatasetOperations(definition) : "PRIVATE_SOURCE";
  const revision = describeDatasetRevision({
    definition,
    revision: 1,
    schemaSql,
    operationSource,
  });
  const approved = {
    revision,
    schemaSql,
    operationSource,
    active: true,
    cursor: {
      workspaceId: "w",
      datasetId: id(1),
      hostEpoch: "epoch",
      approvedRevisionHash: revision.revisionSha256,
      revision: 0,
      digest: "0".repeat(64),
    },
    checkpointSha256: "2".repeat(64),
  };
  h.source.set("private/dataset.json", Buffer.from(JSON.stringify(definition)));
  h.source.set(
    "app/app.publish.json",
    Buffer.from(
      JSON.stringify({
        entryPath: "index.js",
        inputs: ["index.js"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          datasetPath: "private/dataset.json",
          revision: 1,
          revisionSha256: revision.revisionSha256,
          operationIds: includeRead ? [id(5), id(6)] : [id(5)],
          createFields: [{ operationId: id(5), fieldIds: [id(4)] }],
        },
      }),
    ),
  );
  const original = h.relay.getMockImplementation()!;
  h.relay.mockImplementation(async (...args) => {
    if (args[1].endsWith("/artifacts")) return approved;
    if (args[1].endsWith("/backend/activate"))
      return { publicationId: "a".repeat(64), authorityRevision: 1, datasetIds: [id(1)] };
    return original(...args);
  });
  return { ...h, approved };
}
function withCollection(h: ReturnType<typeof harness>, declaration = collection) {
  h.source.set(
    "app/app.publish.json",
    Buffer.from(
      JSON.stringify({
        entryPath: "index.js",
        inputs: ["index.js"],
        packageMap: {},
        collection: {
          ...declaration,
          collectionPath: posix.relative("app", declaration.collectionPath),
        },
      }),
    ),
  );
  h.source.set(`${declaration.collectionPath}/collection.yaml`, Buffer.from(collectionSchema));
  return h;
}

describe("owner app publication", () => {
  it("prepares a shared Collection app from trusted rules and activates only its binding", async () => {
    const h = withDataset(harness());
    const prepared = await h.prepare();
    expect(prepared.capabilities[0]).toMatchObject({
      kind: "dataset",
      operations: [{ name: "submit", access: "link" }],
    });
    expect(prepared.sourcePaths).toEqual(["app/app.publish.json", "app/index.js"]);
    expect(await h.approve(prepared)).toMatchObject({ kind: "published", authorityRevision: 1 });
    expect(h.relay.mock.calls.filter((call) => call[1].endsWith("/artifacts"))).toHaveLength(3);
    expect(
      h.relay.mock.calls.some(
        (call) =>
          call[1].endsWith("/collection-approval") ||
          call[1].endsWith(`/datasets/${id(1)}/activate`),
      ),
    ).toBe(false);
    expect(h.relay.mock.calls.at(-1)![1]).toMatch(/backend\/activate$/);
  });
  it("rejects a changed or offline dataset before uploading any public artifacts", async () => {
    const h = withDataset(harness()),
      prepared = await h.prepare();
    h.approved.active = false;
    await expect(h.approve(prepared)).rejects.toThrow(/rules changed/);
    expect(h.upload).not.toHaveBeenCalled();
    expect(h.relay.mock.calls.some((call) => call[1].endsWith("/app-publications"))).toBe(false);
  });
  it("publishes an app to the workspace's members without a link", async () => {
    const h = harness();
    const original = h.relay.getMockImplementation()!;
    const bodies: Record<string, unknown>[] = [];
    h.relay.mockImplementation(async (credentials, path, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (body?.audience !== "workspace") return original(credentials, path, init);
      bodies.push(body);
      return {
        publicationId: "a".repeat(64),
        candidate: parseAppPublicationCandidate(body.candidate, APP_PUBLICATION_LIMITS),
        active: true,
        authorityRevision: 1,
        owner: { workspaceId: "w", shareId: "members", ownerUserId: "owner" },
      };
    });
    const workspace = {
      action: "prepare",
      workspaceId: "w",
      appRoot: "app",
      audience: "workspace",
    };
    await expect(h.invoke({ ...workspace, shareId: "s", grantId: "g" })).rejects.toThrow(
      /for a link, or/,
    );
    const prepared = await h.invoke(workspace);
    if (prepared.kind !== "prepared") throw new Error("not prepared");
    expect(prepared.audience).toBe("workspace");
    expect(await h.approve(prepared)).toMatchObject({
      kind: "published",
      publicationId: "a".repeat(64),
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ audience: "workspace" });
    expect(bodies[0]).not.toHaveProperty("grantId");
    expect(h.relay.mock.calls.some((call) => call[1].endsWith("/shares/links"))).toBe(false);
  });
  it("reports an app published without confirmed Collection access", async () => {
    const h = withDataset(harness()),
      prepared = await h.prepare();
    const original = h.relay.getMockImplementation()!;
    h.relay.mockImplementation(async (...args) =>
      args[1].endsWith("/backend/activate")
        ? { publicationId: "a".repeat(64), authorityRevision: 1, datasetIds: [id(99)] }
        : original(...args),
    );
    await expect(h.approve(prepared)).rejects.toThrow(/app is published.*Collection access/);
  });
  it("captures and reviews the exact selected collection before granting access", async () => {
    const h = withCollection(harness());
    const prepared = await h.prepare();
    const capability = {
      ...collection,
      schemaSha256: hash(collectionSchema),
      allowedFields: ["destination", "name"],
      readFields: ["destination", "name"],
    };
    expect(prepared.capabilities).toEqual([capability]);
    expect(prepared.sourcePaths).toContain("app/responses/collection.yaml");
    expect(h.compile.mock.calls[0]![0].inputs.map((file) => file.path)).toEqual(
      prepared.sourcePaths,
    );
    expect(
      h.relay.mock.calls.every(
        (call) => call[1].endsWith("/shares/links") || call[1].includes("/app-publications?"),
      ),
    ).toBe(true);
    expect(await h.approve(prepared)).toMatchObject({ kind: "published", authorityRevision: 2 });
    const publishBody = JSON.parse(String(h.relay.mock.calls.at(-2)![2]!.body));
    expect(publishBody.candidate.capabilities).toEqual([capability]);
    expect(
      publishBody.candidate.inputs.find((file: { path: string }) =>
        file.path.endsWith("collection.yaml"),
      ).sha256,
    ).toBe(hash(collectionSchema));
    expect(JSON.parse(String(h.relay.mock.calls.at(-1)![2]!.body))).toEqual({
      expectedAuthorityRevision: 1,
      capability,
    });
  });
  it.each(["outside", "malformed", "missing-field", "oversized"])(
    "refuses %s collection schema before compiling",
    async (kind) => {
      const h = withCollection(
        harness(),
        kind === "outside" ? { ...collection, collectionPath: "private/responses" } : collection,
      );
      if (kind === "malformed")
        h.source.set("app/responses/collection.yaml", Buffer.from("fields: ["));
      if (kind === "missing-field")
        h.source.set(
          "app/responses/collection.yaml",
          Buffer.from("fields:\n  name:\n    type: text\n"),
        );
      if (kind === "oversized")
        h.source.set("app/responses/collection.yaml", Buffer.alloc(65_537, 32));
      await expect(h.prepare()).rejects.toThrow();
      expect(h.compile).not.toHaveBeenCalled();
      expect(h.upload).not.toHaveBeenCalled();
      if (kind === "outside")
        expect(
          h.requests.filter((method) => method === "versionedText.captureSources"),
        ).toHaveLength(1);
    },
  );
  it.each(["network", "null", "mismatch"])(
    "reports partial publication and permits retry after %s collection approval failure",
    async (kind) => {
      const h = withCollection(harness()),
        prepared = await h.prepare();
      const original = h.relay.getMockImplementation()!;
      h.relay.mockImplementation(async (...args) => {
        if (!args[1].endsWith("/collection-approval")) return original(...args);
        if (kind === "network") throw new Error("404");
        return {
          publicationId: "a".repeat(64),
          authorityRevision: 2,
          capability: kind === "null" ? null : { ...prepared.capabilities[0], readFields: [] },
        };
      });
      await expect(h.approve(prepared)).rejects.toThrow("The app is published.");
      expect(
        h.relay.mock.calls.filter((call) => call[1].endsWith("/app-publications")),
      ).toHaveLength(1);
      h.relay.mockImplementation(original);
      expect(await h.approve(await h.prepare())).toMatchObject({
        kind: "published",
        authorityRevision: 2,
      });
    },
  );
  it("preserves the full collection capability when reviewing and approving reactivation", async () => {
    const h = withCollection(harness()),
      prepared = await h.prepare();
    await h.approve(prepared);
    const { candidate } = JSON.parse(String(h.relay.mock.calls.at(-2)![2]!.body));
    const owner = {
      workspaceId: "w",
      ownerUserId: "owner",
      shareId: "s",
      grantId: "g",
      generation: 7,
    };
    h.relay.mockResolvedValueOnce({
      publicationId: "a".repeat(64),
      candidate,
      owner,
      active: false,
      authorityRevision: 3,
    });
    const reviewed = await h.invoke({
      action: "reviewReactivation",
      workspaceId: "w",
      publicationId: "a".repeat(64),
    });
    if (reviewed.kind !== "prepared") throw new Error("Expected reviewed publication.");
    expect(reviewed.capabilities).toEqual(prepared.capabilities);
    expect(reviewed.candidateDigest).toBe(prepared.candidateDigest);
    h.relay.mockResolvedValueOnce({
      publicationId: "a".repeat(64),
      owner,
      active: true,
      authorityRevision: 4,
    });
    expect(await h.approve(reviewed)).toMatchObject({ kind: "published", authorityRevision: 5 });
    expect(JSON.parse(String(h.relay.mock.calls.at(-1)![2]!.body))).toEqual({
      expectedAuthorityRevision: 4,
      capability: prepared.capabilities[0],
    });
  });
  it("prepares exact sources without upload, then approves the displayed digest and supports withdrawal", async () => {
    const h = harness(),
      prepared = await h.prepare();
    expect(prepared).toMatchObject({
      audience: {
        shareId: "s",
        grantId: "g",
        selector: { paths: ["app"], versionId: null },
        access: "view",
      },
      externalNetwork: true,
      capabilities: [],
      sourcePaths: ["app/app.publish.json", "app/index.js"],
    });
    expect(h.upload).not.toHaveBeenCalled();
    h.source.set("app/index.js", Buffer.from("later source edit"));
    expect(await h.approve(prepared)).toMatchObject({ kind: "published", authorityRevision: 1 });
    const body = JSON.parse(String(h.relay.mock.calls.at(-1)![2]!.body));
    expect(body.expectedGrantGeneration).toBe(7);
    expect(body.candidate.sourceRevision).toBe(prepared.sourceRevision);
    expect(
      body.candidate.inputs.find((row: { path: string }) => row.path === "app/index.js").sha256,
    ).toBe(hash("document.body.textContent='trip';"));
    await expect(h.approve(prepared)).rejects.toThrow("expired");
    expect(
      await h.invoke({
        action: "withdraw",
        workspaceId: "w",
        publicationId: "a".repeat(64),
        expectedAuthorityRevision: 1,
      }),
    ).toMatchObject({ kind: "withdrawn", authorityRevision: 2 });
  });

  it("shows the outside calls for review, and leaves sharing them to the dohc window", async () => {
    const h = harness();
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js"],
          packageMap: {},
          external: {
            usage: {
              method: "GET",
              url: "https://api.example.com/v1/usage",
              secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
              access: "viewers",
            },
          },
        }),
      ),
    );
    expect((await h.prepare()).external).toMatchObject([{ name: "usage", access: "viewers" }]);
    await expect(h.cli("w", prepareInput)).rejects.toThrow("Share it in the dohc window");
  });

  it("refuses to share an app that reads the daily work summary, from any caller", async () => {
    const h = harness();
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js"],
          packageMap: {},
          workSummary: true,
        }),
      ),
    );
    await expect(h.prepare()).rejects.toThrow("can't be shared");
    await expect(h.cli("w", prepareInput)).rejects.toThrow("can't be shared");
  });

  it("refuses to share an app that messages its owner's agent, from any caller", async () => {
    const h = harness();
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js"],
          packageMap: {},
          agent: true,
        }),
      ),
    );
    await expect(h.prepare()).rejects.toThrow(
      "sends messages to your agent, so it can't be shared",
    );
    await expect(h.cli("w", prepareInput)).rejects.toThrow("can't be shared");
  });

  it("revokes collection access with the current authority revision", async () => {
    const h = withCollection(harness());
    const result = await h.invoke({
      action: "revokeCollection",
      workspaceId: "w",
      publicationId: "a".repeat(64),
      expectedAuthorityRevision: 7,
    });
    expect(result).toEqual({
      kind: "collectionRevoked",
      publicationId: "a".repeat(64),
      authorityRevision: 8,
    });
    expect(JSON.parse(String(h.relay.mock.calls.at(-1)![2]!.body))).toEqual({
      expectedAuthorityRevision: 7,
      capability: null,
    });
  });
  it.each(["abort", "conflict", "retired"])(
    "preserves %s during collection approval",
    async (kind) => {
      const h = withCollection(harness()),
        prepared = await h.prepare();
      const original = h.relay.getMockImplementation()!;
      h.relay.mockImplementation(async (...args) => {
        if (!args[1].endsWith("/collection-approval")) return original(...args);
        if (kind === "abort") {
          h.controller.abort();
          throw h.controller.signal.reason;
        }
        if (kind === "retired") h.retire();
        throw new Error("Publication authority changed.");
      });
      if (kind === "abort")
        await expect(h.approve(prepared)).rejects.toMatchObject({ name: "AbortError" });
      else
        await expect(h.approve(prepared)).rejects.toThrow(
          kind === "retired" ? "retired" : "Publication authority changed.",
        );
    },
  );
  it.each(["wrong-id", "wrong-revision", "not-revoked", "stale", "retired"])(
    "does not confirm %s revocation",
    async (kind) => {
      const h = harness();
      h.relay.mockImplementationOnce(async () => {
        if (kind === "stale") throw new Error("Publication authority changed.");
        if (kind === "retired") h.retire();
        return {
          publicationId: (kind === "wrong-id" ? "b" : "a").repeat(64),
          authorityRevision: kind === "wrong-revision" ? 7 : 8,
          capability: kind === "not-revoked" ? collection : null,
        };
      });
      await expect(
        h.invoke({
          action: "revokeCollection",
          workspaceId: "w",
          publicationId: "a".repeat(64),
          expectedAuthorityRevision: 7,
        }),
      ).rejects.toThrow();
    },
  );
  it("refuses approval of a different digest before upload", async () => {
    const h = harness(),
      prepared = await h.prepare();
    await expect(h.approve(prepared, "b".repeat(64))).rejects.toThrow("candidate changed");
    expect(h.upload).not.toHaveBeenCalled();
    await h.invoke({ action: "cancel", workspaceId: "w", approvalId: prepared.approvalId });
    await expect(h.approve(prepared)).rejects.toThrow("expired");
  });
  it("reviews immutable withdrawn bytes before an explicit revision-checked republish", async () => {
    const h = harness(),
      first = await h.prepare();
    await h.approve(first);
    const body = JSON.parse(String(h.relay.mock.calls.at(-1)![2]!.body));
    const owner = {
      workspaceId: "w",
      ownerUserId: "owner",
      shareId: "s",
      grantId: "g",
      generation: 7,
    };
    h.relay.mockResolvedValueOnce({
      publicationId: "a".repeat(64),
      candidate: body.candidate,
      owner,
      active: false,
      authorityRevision: 2,
    });
    const reviewed = await h.invoke({
      action: "reviewReactivation",
      workspaceId: "w",
      publicationId: "a".repeat(64),
    });
    if (reviewed.kind !== "prepared") throw new Error("Expected reviewed publication.");
    expect(reviewed.candidateDigest).toBe(first.candidateDigest);
    await expect(h.approve(reviewed, "b".repeat(64))).rejects.toThrow("candidate changed");
    h.relay.mockResolvedValueOnce({
      publicationId: "a".repeat(64),
      owner,
      active: true,
      authorityRevision: 3,
    });
    expect(await h.approve(reviewed)).toMatchObject({ kind: "published", authorityRevision: 3 });
    expect(h.relay.mock.calls.at(-1)![1]).toMatch(/\/reactivate$/);
    expect(JSON.parse(String(h.relay.mock.calls.at(-1)![2]!.body))).toEqual({
      expectedAuthorityRevision: 2,
      agent: null,
    });
    expect(h.upload).toHaveBeenCalledOnce();
  });
  it("refuses an individual bundle above the relay blob cap before approval", async () => {
    const h = harness();
    h.compile.mockImplementationOnce(async (request) => {
      const built = await compileClosedApp(request);
      built.files[0]!.byteLength = 20 * 1024 * 1024 + 1;
      return built;
    });
    await expect(h.prepare()).rejects.toThrow("bundle bound");
    expect(h.upload).not.toHaveBeenCalled();
  });
  it.each(["metadata", "blob"])(
    "refuses withdrawn publications above the %s limit before approval",
    async (kind) => {
      const baseline = harness();
      await baseline.approve(await baseline.prepare());
      const { candidate } = JSON.parse(String(baseline.relay.mock.calls.at(-1)![2]!.body));
      if (kind === "metadata")
        candidate.compilerIdentity.version = "x".repeat(APP_PUBLICATION_MAX_REQUEST_BYTES + 1);
      else candidate.files[0].byteLength = APP_PUBLICATION_MAX_BLOB_BYTES + 1;
      const h = harness();
      h.relay.mockResolvedValueOnce({
        publicationId: "a".repeat(64),
        candidate,
        active: false,
        authorityRevision: 2,
        owner: {
          workspaceId: "w",
          ownerUserId: "owner",
          shareId: "s",
          grantId: "g",
          generation: 7,
        },
      });
      await expect(
        h.invoke({ action: "reviewReactivation", workspaceId: "w", publicationId: "a".repeat(64) }),
      ).rejects.toThrow();
      expect(h.upload).not.toHaveBeenCalled();
      expect(h.relay).toHaveBeenCalledOnce();
      expect(h.relay.mock.calls[0]![2]?.method).toBeUndefined();
    },
  );
  it.each([
    [-1, false],
    [0, false],
    [1, false],
    [0, true],
    [1, true],
  ])(
    "checks the complete publication envelope at the byte limit %i, with a live version: %s",
    async (offset, live) => {
      /** A version already live on the link, so the publish names it as the one it replaces. */
      const withLive = (h: ReturnType<typeof harness>) => {
        const original = h.relay.getMockImplementation()!;
        if (live)
          h.relay.mockImplementation(async (...args) =>
            args[1].includes("/app-publications?")
              ? {
                  publications: [
                    {
                      publicationId: "b".repeat(64),
                      authorityRevision: 1,
                      shareId: "s",
                      grantId: "g",
                      appRoot: "app",
                      sourceRevision: "c".repeat(64),
                      active: true,
                      audience: "link",
                      datasetCapabilities: [],
                      collectionCapability: null,
                      linkCurrent: true,
                      manifestUnavailable: false,
                      createdAtMs: 1,
                    },
                  ],
                  nextCursor: null,
                }
              : original(...args),
          );
        return h;
      };
      const baseline = withLive(harness());
      await baseline.approve(await baseline.prepare());
      const baselineBody = String(baseline.relay.mock.calls.at(-1)![2]!.body);
      expect(JSON.parse(baselineBody).expectedCurrentPublicationId).toBe(
        live ? "b".repeat(64) : null,
      );
      const targetBytes = APP_PUBLICATION_MAX_REQUEST_BYTES + offset;
      const paddingBytes = targetBytes - Buffer.byteLength(baselineBody, "utf8");
      const h = withLive(harness());
      h.compile.mockImplementationOnce(async (request) => {
        const built = await compileClosedApp(request);
        built.compiler.version += "x".repeat(paddingBytes);
        return built;
      });
      if (offset > 0) {
        await expect(h.prepare()).rejects.toThrow("supported publication size");
        expect(h.upload).not.toHaveBeenCalled();
        expect(
          h.relay.mock.calls.every(
            (call) => call[1].endsWith("/shares/links") || call[1].includes("/app-publications?"),
          ),
        ).toBe(true);
        return;
      }
      const prepared = await h.prepare();
      expect(h.upload).not.toHaveBeenCalled();
      await h.approve(prepared);
      expect(Buffer.byteLength(String(h.relay.mock.calls.at(-1)![2]!.body), "utf8")).toBe(
        targetBytes,
      );
    },
  );
  it("refuses source declarations that change before final capture", async () => {
    const h = harness();
    h.setBeforeCapture((count) => {
      if (count === 2) h.source.set("app/app.publish.json", Buffer.from("{}"));
    });
    await expect(h.prepare()).rejects.toThrow("declaration changed");
    expect(h.compile).not.toHaveBeenCalled();
  });
  it("preflights all declared paths before reading their bytes", async () => {
    const h = harness();
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "../private/index.js",
          inputs: ["../private/index.js"],
          packageMap: {},
        }),
      ),
    );
    await expect(h.prepare()).rejects.toThrow("outside this link");
    expect(h.requests.filter((method) => method === "versionedText.captureSources")).toHaveLength(
      1,
    );
  });
  it.each(["renderer", "credential", "physical"])(
    "refuses approval after %s authority changes",
    async (kind) => {
      const h = harness(),
        prepared = await h.prepare();
      if (kind === "renderer") h.switchRenderer();
      if (kind === "credential") h.switchCredential();
      if (kind === "physical") h.controller.abort();
      await expect(h.approve(prepared)).rejects.toThrow(
        kind === "physical" ? "aborted" : "expired",
      );
      expect(h.upload).not.toHaveBeenCalled();
    },
  );
  it("checks blobs/have before uploading and skips blobs the relay already holds", async () => {
    const h = harness();
    h.source.set("app/style.css", Buffer.from("body { color: #222; }"));
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js", "style.css"],
          packageMap: {},
        }),
      ),
    );
    h.source.set(
      "app/index.js",
      Buffer.from("import './style.css';document.body.textContent='x';"),
    );
    const prepared = await h.prepare();
    const original = h.relay.getMockImplementation()!;
    let requestedHashes: string[] = [];
    h.relay.mockImplementation(async (credentials, path, init) => {
      if (path.endsWith("/blobs/have")) {
        const body = JSON.parse(String(init!.body)) as { sha256s: string[] };
        requestedHashes = body.sha256s;
        return { ok: true, missing: body.sha256s.slice(1) };
      }
      return original(credentials, path, init);
    });
    expect(await h.approve(prepared)).toMatchObject({ kind: "published" });
    expect(requestedHashes.length).toBeGreaterThanOrEqual(2);
    expect(h.upload).toHaveBeenCalledTimes(requestedHashes.length - 1);
    expect(h.upload.mock.calls.map((call) => call[2])).toEqual(requestedHashes.slice(1));

    // Falls back to uploading all blobs when blobs/have fails with an ordinary error.
    h.upload.mockClear();
    const second = await h.prepare();
    h.relay.mockImplementation(async (credentials, path, init) => {
      if (path.endsWith("/blobs/have")) throw new Error("Sharing failed (404).");
      return original(credentials, path, init);
    });
    expect(await h.approve(second)).toMatchObject({ kind: "published" });
    expect(h.upload).toHaveBeenCalledTimes(requestedHashes.length);
  });

  it("keeps the prepared grant generation for the relay CAS", async () => {
    const h = harness(),
      prepared = await h.prepare();
    h.grant.generation++;
    await expect(h.approve(prepared)).rejects.toThrow("grant conflict");
  });
  it("does not publish after compiler or upload failure", async () => {
    const h = harness();
    h.compile.mockRejectedValueOnce(new Error("compiler failed"));
    await expect(h.prepare()).rejects.toThrow("compiler failed");
    const prepared = await h.prepare();
    h.upload.mockRejectedValueOnce(new Error("upload failed"));
    await expect(h.approve(prepared)).rejects.toThrow("upload failed");
    expect(
      h.relay.mock.calls.every(
        (call) =>
          call[1].endsWith("/shares/links") ||
          call[1].endsWith("/blobs/have") ||
          call[1].includes("/app-publications?"),
      ),
    ).toBe(true);
  });
  it("refuses overlapping preparation in one window", async () => {
    const h = harness();
    let release!: () => void;
    let entered!: () => void;
    const compiling = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.compile.mockImplementationOnce(async (request) => {
      entered();
      await blocked;
      return compileClosedApp(request);
    });
    const first = h.prepare();
    await compiling;
    await expect(h.prepare()).rejects.toThrow("already preparing");
    release();
    const prepared = await first;
    await h.invoke({ action: "cancel", workspaceId: "w", approvalId: prepared.approvalId });
  });
  const multiAppPreparationHarness = () => {
    const h = harness();
    h.grant.selector = { paths: ["app", "budget", "third"], versionId: null };
    for (const root of ["budget", "third"]) {
      h.source.set(
        `${root}/app.publish.json`,
        Buffer.from(JSON.stringify({ entryPath: "index.js", inputs: ["index.js"] })),
      );
      h.source.set(
        `${root}/index.js`,
        Buffer.from(`document.body.textContent=${JSON.stringify(root)};`),
      );
    }
    const prepareRoot = async (appRoot: string) => {
      const result = await h.invoke({
        action: "prepare",
        workspaceId: "w",
        appRoot,
        shareId: "s",
        grantId: "g",
      });
      if (result.kind !== "prepared") throw new Error(`expected prepared for ${appRoot}`);
      return result;
    };
    return { h, prepareRoot };
  };
  it("keeps a paused app's prepared candidate for its own window when another app prepares and cancels", async () => {
    const { h, prepareRoot } = multiAppPreparationHarness();
    const trip = await prepareRoot("app");
    const budget = await prepareRoot("budget");
    await h.invoke({ action: "cancel", workspaceId: "w", approvalId: budget.approvalId });

    await expect(
      h.invoke(
        {
          action: "approve",
          workspaceId: "w",
          approvalId: trip.approvalId,
          candidateDigest: trip.candidateDigest,
        },
        2,
      ),
    ).rejects.toThrow("expired");

    expect(await h.approve(trip)).toMatchObject({ kind: "published", authorityRevision: 1 });
  });
  it("replaces a same-app preparation and evicts the oldest candidate when a window prepares a third app", async () => {
    const { h, prepareRoot } = multiAppPreparationHarness();
    const first = await prepareRoot("app");
    const replaced = await prepareRoot("app");
    await expect(h.approve(first)).rejects.toThrow("expired");

    const second = await prepareRoot("budget");
    const third = await prepareRoot("third");
    await expect(h.approve(replaced)).rejects.toThrow("expired");
    expect(await h.approve(second)).toMatchObject({ kind: "published", authorityRevision: 1 });
    expect(await h.approve(third)).toMatchObject({ kind: "published", authorityRevision: 1 });
  });
  it("rejects received shares before credentials, capture, or compilation", async () => {
    const h = harness();
    h.workspace.shareView = { shareId: "received" };
    await expect(h.prepare()).rejects.toThrow("original workspace");
    expect(h.requests).toEqual([]);
    expect(h.flush).not.toHaveBeenCalled();
  });
  it("preserves an empty list page with a continuation and refuses another app's rows", async () => {
    const h = harness(),
      cursor = "c".repeat(64);
    h.relay.mockResolvedValueOnce({ publications: [], nextCursor: cursor });
    expect(await h.invoke({ action: "list", workspaceId: "w", appRoot: "app" })).toEqual({
      kind: "listed",
      publications: [],
      nextCursor: cursor,
    });
    expect(h.requests).toEqual([]);
    h.relay.mockResolvedValueOnce({
      publications: [
        {
          publicationId: "a".repeat(64),
          authorityRevision: 1,
          shareId: "s",
          grantId: "g",
          appRoot: "another",
          sourceRevision: "d".repeat(64),
          active: true,
          audience: "link",
          datasetCapabilities: [],
          collectionCapability: null,
          linkCurrent: true,
          manifestUnavailable: false,
        },
      ],
      nextCursor: null,
    });
    await expect(
      h.invoke({ action: "list", workspaceId: "w", appRoot: "app", cursor }),
    ).rejects.toThrow("another app");
    const damaged = {
      publicationId: "a".repeat(64),
      authorityRevision: 1,
      shareId: "s",
      grantId: "g",
      active: true,
      audience: "link",
      datasetCapabilities: "unavailable",
      collectionCapability: null,
      linkCurrent: true,
      manifestUnavailable: true,
    };
    h.relay.mockResolvedValueOnce({ publications: [damaged], nextCursor: null });
    expect(await h.invoke({ action: "list", workspaceId: "w", appRoot: "app" })).toEqual({
      kind: "listed",
      publications: [damaged],
      nextCursor: null,
    });
  });
  it("lists publications from a newer server that adds fields, and says an unreadable list needs an update", async () => {
    const h = harness();
    const row = {
      publicationId: "a".repeat(64),
      authorityRevision: 1,
      audience: "link",
      shareId: "s",
      grantId: "g",
      active: true,
      linkCurrent: true,
      collectionCapability: null,
      datasetCapabilities: [],
      manifestUnavailable: false,
      appRoot: "app",
      sourceRevision: "d".repeat(64),
      operatorTakedown: { actor: "operator", disabledAtMs: 1, reason: "Spam" },
      approvalProvenance: {
        agent: { kind: "agent", label: "Helper", labelSource: "agent-declared" },
        selector: null,
        access: "view",
        committedCandidateDigest: "e".repeat(64),
        sourceRevision: "d".repeat(64),
        capabilities: [],
      },
    };
    h.relay.mockResolvedValueOnce({
      publications: [
        {
          ...row,
          addedLater: 1,
          operatorTakedown: { ...row.operatorTakedown, addedLater: 1 },
          approvalProvenance: {
            ...row.approvalProvenance,
            addedLater: 1,
            agent: { ...row.approvalProvenance.agent, addedLater: 1 },
          },
        },
      ],
      nextCursor: null,
      addedLater: 1,
    });
    expect(await h.invoke({ action: "list", workspaceId: "w", appRoot: "app" })).toEqual({
      kind: "listed",
      publications: [row],
      nextCursor: null,
    });
    const { linkCurrent: _, ...changed } = row;
    h.relay.mockResolvedValueOnce({ publications: [changed], nextCursor: null });
    await expect(h.invoke({ action: "list", workspaceId: "w", appRoot: "app" })).rejects.toThrow(
      "dohc could not read the server's app publications. dohc or the server needs an update.",
    );
  });
  it("counts only the relay's not_found 404 as a list the server does not publish", () => {
    const notFound = { ok: false, error: "Not found.", code: "not_found" };
    expect(publicationListUnavailable(404, notFound)).toBe(true);
    // A proxy in front of a self-hosted relay can answer 403 or a bare 404 while links stay live.
    expect(publicationListUnavailable(403, { ok: false, code: "forbidden" })).toBe(false);
    expect(publicationListUnavailable(403, notFound)).toBe(false);
    expect(publicationListUnavailable(404, null)).toBe(false);
    expect(publicationListUnavailable(404, { ok: false })).toBe(false);
    expect(publicationListUnavailable(404, { ok: false, code: "share_access_removed" })).toBe(
      false,
    );
    expect(
      [400, 401, 409, 429, 500, 502, 503, 504].map((status) =>
        publicationListUnavailable(status, notFound),
      ),
    ).toEqual(Array(8).fill(false));
  });
  it("answers listUnavailable when the relay says not found, and throws any other failure", async () => {
    const h = harness();
    h.relayOrUnavailable.mockResolvedValueOnce({ kind: "unavailable" });
    expect(await h.invoke({ action: "list", workspaceId: "w", appRoot: "app" })).toEqual({
      kind: "listUnavailable",
    });
    expect(h.relayOrUnavailable).toHaveBeenLastCalledWith(
      expect.anything(),
      "/sync/w/app-publications?appRoot=app",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    h.relay.mockRejectedValueOnce(new Error("Sharing failed (503)."));
    await expect(h.invoke({ action: "list", workspaceId: "w", appRoot: "app" })).rejects.toThrow(
      "Sharing failed (503).",
    );
  });
});

it("publishes only the link read and fields explicitly selected by the owner", async () => {
  const h = withDataset(harness(), true),
    prepared = await h.prepare();
  const linkReads = [{ operationId: id(6), fieldIds: [id(3), id(4)] }];
  await h.invoke({
    action: "approve",
    workspaceId: "w",
    approvalId: prepared.approvalId,
    candidateDigest: prepared.candidateDigest,
    linkReads,
  });
  const publication = h.relay.mock.calls.find((call) => call[1].endsWith("/app-publications"))!;
  expect(JSON.parse(String(publication[2]!.body)).candidate.capabilities[0].linkReads).toEqual(
    linkReads,
  );
});
it("rejects forged link read fields before uploading publication artifacts", async () => {
  const h = withDataset(harness(), true),
    prepared = await h.prepare();
  await expect(
    h.invoke({
      action: "approve",
      workspaceId: "w",
      approvalId: prepared.approvalId,
      candidateDigest: prepared.candidateDigest,
      linkReads: [{ operationId: id(6), fieldIds: [id(4)] }],
    }),
  ).rejects.toThrow();
  expect(h.upload).not.toHaveBeenCalled();
});

it("keeps the publication candidate unchanged when no read is approved", async () => {
  const h = withDataset(harness(), true),
    prepared = await h.prepare();
  await h.invoke({
    action: "approve",
    workspaceId: "w",
    approvalId: prepared.approvalId,
    candidateDigest: prepared.candidateDigest,
    linkReads: [],
  });
  const publication = h.relay.mock.calls.find((call) => call[1].endsWith("/app-publications"))!;
  const candidate = JSON.parse(String(publication[2]!.body)).candidate;
  expect(hash(JSON.stringify(candidate))).toBe(prepared.candidateDigest);
  expect(candidate.capabilities[0].operations[0]).not.toHaveProperty("display");
  expect(candidate.capabilities[0].operations[1]).not.toHaveProperty("display");
  expect(candidate.capabilities[0].operations[1]).not.toHaveProperty("fields");
  expect(prepared.capabilities[0]).toMatchObject({
    kind: "dataset",
    operations: [
      {
        operationId: id(5),
        display: { kind: "create", label: "Submit", fields: ["Name"] },
      },
      {
        operationId: id(6),
        display: { kind: "read", label: "List", fields: ["ID", "Name"] },
      },
    ],
  });
});

it("adds verified display metadata on dataset reactivation review and publication listing without changing stored digests", async () => {
  const h = withDataset(harness(), true);
  const prepared = await h.prepare();
  await h.approve(prepared);
  const publishCall = h.relay.mock.calls.find((call) => call[1].endsWith("/app-publications"))!;
  const { candidate } = JSON.parse(String(publishCall[2]!.body));
  const storedCapability = candidate.capabilities[0];
  expect(storedCapability.operations[0]).not.toHaveProperty("display");
  const owner = {
    workspaceId: "w",
    ownerUserId: "owner",
    shareId: "s",
    grantId: "g",
    generation: 7,
  };
  const original = h.relay.getMockImplementation()!;
  h.relay.mockImplementation(async (...args) => {
    if (args[1].endsWith(`/app-publications/${"a".repeat(64)}`)) {
      return {
        publicationId: "a".repeat(64),
        candidate,
        owner,
        active: false,
        authorityRevision: 2,
      };
    }
    if (args[1].includes("/app-publications?")) {
      return {
        publications: [
          {
            publicationId: "a".repeat(64),
            authorityRevision: 2,
            shareId: "s",
            grantId: "g",
            appRoot: "app",
            sourceRevision: candidate.sourceRevision,
            active: true,
            audience: "link",
            datasetCapabilities: [storedCapability],
            collectionCapability: null,
            linkCurrent: true,
            manifestUnavailable: false,
          },
        ],
        nextCursor: null,
      };
    }
    return original(...args);
  });
  const reactivated = await h.invoke({
    action: "reviewReactivation",
    workspaceId: "w",
    publicationId: "a".repeat(64),
  });
  expect(reactivated).toMatchObject({
    kind: "prepared",
    candidateDigest: prepared.candidateDigest,
    capabilities: [
      {
        kind: "dataset",
        operations: [
          { operationId: id(5), display: { kind: "create", label: "Submit", fields: ["Name"] } },
          { operationId: id(6), display: { kind: "read", label: "List", fields: ["ID", "Name"] } },
        ],
      },
    ],
  });
  const artifactsBeforeList = h.relay.mock.calls.filter((call) =>
    call[1].endsWith("/artifacts"),
  ).length;
  const listed = await h.invoke({ action: "list", workspaceId: "w", appRoot: "app" });
  expect(listed).toMatchObject({
    kind: "listed",
    publications: [{ datasetCapabilities: [storedCapability] }],
  });
  expect(h.relay.mock.calls.filter((call) => call[1].endsWith("/artifacts"))).toHaveLength(
    artifactsBeforeList,
  );
});

it("falls back to custom action display when generated operations have a custom SQL trigger", async () => {
  const base = withDataset(harness(), true);
  const triggered = withDataset(
    harness(),
    true,
    `${base.approved.schemaSql}\nCREATE TRIGGER audit_insert AFTER INSERT ON responses BEGIN SELECT 1; END;`,
  );
  const prepared = await triggered.prepare();
  expect(prepared.capabilities[0]).toMatchObject({
    kind: "dataset",
    operations: [
      { operationId: id(5), display: { kind: "action", label: "Submit", fields: [] } },
      { operationId: id(6), display: { kind: "action", label: "List", fields: [] } },
    ],
  });
});

it("checks relay-returned revisions directly on every publication preparation", async () => {
  const h = withDataset(harness(), true);
  const verify = vi.spyOn(datasetAuthorization, "hasGeneratedDatasetRevision");
  const generate = vi.spyOn(datasetOperations, "generateDatasetOperations");
  try {
    await h.prepare();
    const calls = generate.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    await h.prepare();
    expect(generate.mock.calls.length).toBeGreaterThan(calls);
    expect(verify).toHaveBeenCalled();
    expect(verify.mock.calls.every(([, lookup]) => lookup === undefined)).toBe(true);
    h.approved.revision.definition.operations.reverse();
    const forged = await h.prepare();
    expect(forged.capabilities[0]).toMatchObject({ kind: "dataset" });
    const capability = forged.capabilities[0]!;
    if (capability.kind !== "dataset") throw new Error("Expected dataset capability");
    expect(
      capability.operations.find((operation) => operation.operationId === id(6)),
    ).not.toHaveProperty("fields");
    expect(verify.mock.calls.every(([, lookup]) => lookup === undefined)).toBe(true);
  } finally {
    verify.mockRestore();
    generate.mockRestore();
  }
});

it("returns the scoped link credential only from creation and app suffixes from publication", async () => {
  const h = harness(),
    original = h.relay.getMockImplementation()!;
  h.relay.mockImplementation(async (...args) =>
    args[1].endsWith("/shares/links") && args[2]?.method === "POST"
      ? {
          ok: true,
          workspaceId: "w",
          shareId: "s",
          grantId: "g",
          selector: h.grant.selector,
          access: "view",
          generation: h.grant.generation,
          url: "https://relay.example/s/#secret",
        }
      : original(...args),
  );
  const link = await h.invoke({
    action: "createLink",
    workspaceId: "w",
    appRoot: "app",
    operationId: id(101),
  });
  expect(h.sharesChanged.mock.calls).toEqual([["w"]]);
  expect(link).toMatchObject({
    kind: "linkCreated",
    url: "https://relay.example/s/#secret",
    access: "view",
    selector: { paths: ["app"], versionId: null },
    bearerWarning: expect.stringContaining("anyone who holds it"),
  });
  expect(JSON.parse(String(h.relay.mock.calls[0]![2]!.body))).toMatchObject({
    paths: ["app"],
    access: "view",
    operationId: id(101),
  });
  const result = await h.approve(await h.prepare());
  expect(result).toMatchObject({
    kind: "published",
    appQuery: "?app=" + "a".repeat(64),
    access: "view",
  });
  expect(result).not.toHaveProperty("url");
  expect(result).not.toHaveProperty("urlUnavailable");
  expect(JSON.stringify(h.relay.mock.calls)).not.toContain("#secret");
  expect(await h.approve(await h.prepare())).toMatchObject({ appQuery: "?app=" + "a".repeat(64) });
});

it("keeps an existing credential entirely caller-held and reports its app suffix", async () => {
  const h = harness(),
    result = await h.approve(await h.prepare());
  expect(result).toMatchObject({
    kind: "published",
    appQuery: "?app=" + "a".repeat(64),
    access: "view",
  });
  expect(result).not.toHaveProperty("url");
  await expect(
    h.invoke({ ...prepareInput, url: "https://relay.example/s/#existing" }),
  ).rejects.toThrow();
});

it("returns the orphan grant after retry without receiving another credential", async () => {
  const h = harness();
  h.relay.mockResolvedValue({
    ok: true,
    workspaceId: "w",
    shareId: "s",
    grantId: "g",
    selector: h.grant.selector,
    access: "view",
    urlUnavailable: true,
  });
  expect(
    await h.invoke({
      action: "createLink",
      workspaceId: "w",
      appRoot: "app",
      operationId: id(101),
    }),
  ).toMatchObject({ kind: "urlUnavailable", grantId: "g", shareId: "s" });
  expect(h.sharesChanged.mock.calls).toEqual([["w"]]);
});

it.each(["", ".env", "app/.env", ".dohc/secret", "shared-with-me/app"])(
  "refuses link exposure of %s before calling the relay",
  async (path) => {
    const h = harness();
    await expect(
      h.invoke({
        action: "createLink",
        workspaceId: "w",
        appRoot: "app",
        paths: [path],
        operationId: id(101),
      }),
    ).rejects.toThrow();
    expect(h.relay).not.toHaveBeenCalled();
  },
);

it("requires the trusted original workspace for the link door", async () => {
  const input = { action: "createLink", workspaceId: "w", appRoot: "app", operationId: id(101) };
  const h = harness();
  await expect(h.invoke(input, -1)).rejects.toThrow("untrusted");
  h.workspace.shareView = {};
  await expect(h.invoke(input)).rejects.toThrow("original workspace");
  expect(h.relay).not.toHaveBeenCalled();
});

it("never returns a newly created credential after its grant rotates", async () => {
  const h = harness(),
    original = h.relay.getMockImplementation()!;
  h.relay.mockImplementation(async (...args) =>
    args[1].endsWith("/shares/links") && args[2]?.method === "POST"
      ? {
          ok: true,
          workspaceId: "w",
          shareId: "s",
          grantId: "g",
          selector: h.grant.selector,
          access: "view",
          generation: h.grant.generation,
          url: "https://relay.example/s/#old",
        }
      : original(...args),
  );
  await h.invoke({ action: "createLink", workspaceId: "w", appRoot: "app", operationId: id(101) });
  h.grant.generation++;
  const result = await h.approve(await h.prepare());
  expect(result).toMatchObject({ kind: "published" });
  expect(result).not.toHaveProperty("url");
});

it("refuses owner reactivation review before loading an operator-disabled manifest", async () => {
  const h = harness();
  h.relay.mockResolvedValueOnce({
    publicationId: "a".repeat(64),
    active: false,
    authorityRevision: 2,
    owner: { workspaceId: "w", ownerUserId: "owner", generation: 7 },
    operatorTakedown: { actor: "operator", disabledAtMs: 30, reason: "Confirmed phishing" },
  });
  await expect(
    h.invoke({ action: "reviewReactivation", workspaceId: "w", publicationId: "a".repeat(64) }),
  ).rejects.toThrow("The server operator disabled this publication. Contact the server operator.");
  expect(h.compile).not.toHaveBeenCalled();
  expect(h.relay).toHaveBeenCalledTimes(1);
});

it("shows the operator message when a publish retry returns a taken-down publication", async () => {
  const h = harness(),
    prepared = await h.prepare(),
    original = h.relay.getMockImplementation()!;
  h.relay.mockImplementation(async (...args) => {
    const result = await original(...args);
    if (!args[1].endsWith("/app-publications")) return result;
    return {
      ...(result as Record<string, unknown>),
      active: false,
      operatorTakedown: { actor: "operator", disabledAtMs: 30, reason: "Confirmed phishing" },
    };
  });
  await expect(h.approve(prepared)).rejects.toThrow(
    "The server operator disabled this publication. Contact the server operator.",
  );
  expect(h.relay.mock.calls.some((call) => call[1].endsWith("/reactivate"))).toBe(false);
});

it("allows withdrawal while paused without publishing paused sources", async () => {
  const h = harness();
  h.remote.mockImplementation(async (_workspace, options) => {
    if (!options?.allowPaused) throw new Error("Sync this workspace before sharing.");
    return {
      credentials: {
        serverUrl: "https://account.example",
        relayUrl: "https://relay.example",
        userId: "owner",
        token: "test-only",
        email: "owner@example.test",
      },
      credentialGeneration: 1,
    };
  });
  const input = {
    action: "withdraw",
    workspaceId: "w",
    publicationId: "a".repeat(64),
    expectedAuthorityRevision: 1,
  };
  expect(await h.invoke(input)).toMatchObject({ kind: "withdrawn" });
  expect(h.remote).toHaveBeenCalledWith(h.workspace, { allowPaused: true });
  expect(h.upload).not.toHaveBeenCalled();
  expect(h.flush).not.toHaveBeenCalled();
  await expect(h.prepare()).rejects.toThrow("Sync this workspace");
  h.remote.mockRejectedValueOnce(new Error("wrong account"));
  await expect(h.invoke(input)).rejects.toThrow("wrong account");
});

it("refuses a link read for an action two of the app's Collections share", async () => {
  const h = withDataset(harness(), true);
  const definition = JSON.parse(Buffer.from(h.source.get("private/dataset.json")!).toString());
  const copy = {
    ...definition,
    datasetId: id(11),
    schemaPath: "copy/schema.sql",
    operationsPath: "copy/actions.js",
  };
  const schemaSql = generateDatasetSchema(copy),
    operationSource = generateDatasetOperations(copy),
    revision = describeDatasetRevision({
      definition: copy,
      revision: 1,
      schemaSql,
      operationSource,
    });
  h.source.set("copy/dataset.json", Buffer.from(JSON.stringify(copy)));
  const { dataset, ...manifest } = JSON.parse(
    Buffer.from(h.source.get("app/app.publish.json")!).toString(),
  );
  h.source.set(
    "app/app.publish.json",
    Buffer.from(
      JSON.stringify({
        ...manifest,
        datasets: {
          responses: dataset,
          copy: {
            ...dataset,
            datasetPath: "copy/dataset.json",
            revisionSha256: revision.revisionSha256,
          },
        },
      }),
    ),
  );
  const previous = h.relay.getMockImplementation()!;
  h.relay.mockImplementation(async (...args) =>
    args[1].includes(id(11)) && args[1].endsWith("/artifacts")
      ? {
          ...h.approved,
          revision,
          schemaSql,
          operationSource,
          cursor: {
            ...h.approved.cursor,
            datasetId: id(11),
            approvedRevisionHash: revision.revisionSha256,
          },
        }
      : previous(...args),
  );
  const prepared = await h.prepare();
  await expect(
    h.invoke({
      action: "approve",
      workspaceId: "w",
      approvalId: prepared.approvalId,
      candidateDigest: prepared.candidateDigest,
      linkReads: [{ operationId: id(6), fieldIds: [id(3), id(4)] }],
    }),
  ).rejects.toThrow("Two of this app's Collections share an action");
  expect(h.upload).not.toHaveBeenCalled();
});

it.each([
  "unchanged",
  "edited",
  "already moved",
  "partially followed chain",
  "conflict",
  "two approved versions",
  "named grant",
  "same shared input",
  "changed shared input",
  "refused by the server",
  "secret bindings changed",
  "unreachable",
] as const)("follows a link move when the app is %s", async (scenario) => {
  const h = harness();
  const partialChain = scenario === "partially followed chain";
  const secretChanged = scenario === "secret bindings changed";
  if (secretChanged) {
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js"],
          packageMap: {},
          external: {
            usage: {
              method: "GET",
              url: "https://api.example.com/v1/usage",
              secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
              access: "viewers",
            },
          },
        }),
      ),
    );
  }
  const sharedInput = scenario === "same shared input" || scenario === "changed shared input";
  if (sharedInput) {
    h.grant.selector.paths.push("shared");
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js", "../shared/util.js"],
          packageMap: {},
        }),
      ),
    );
    h.source.set("shared/util.js", Buffer.from("export const value = 1;"));
  }
  await h.approve(await h.prepare());
  const approval = JSON.parse(String(h.relay.mock.lastCall?.[2]?.body));
  const candidate = parseAppPublicationCandidate(approval.candidate, APP_PUBLICATION_LIMITS);
  const original = h.relay.getMockImplementation()!;
  const publicationId = "a".repeat(64);
  let moved = false;
  if (partialChain) h.grant.selector.paths = ["intermediate"];
  for (const [path, content] of h.source) {
    if (!path.startsWith("app/")) continue;
    h.source.delete(path);
    h.source.set(
      "renamed" + path.slice(3),
      scenario === "edited" && path === "app/index.js" ? Buffer.from("alert('changed')") : content,
    );
  }
  if (scenario === "changed shared input")
    h.source.set("shared/util.js", Buffer.from("export const value = 2;"));
  const files = [...h.source]
    .filter(([path]) => path.startsWith("renamed/"))
    .map(([path, content]) => ({ path, sha256: hash(content) }));
  const sync = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});
  h.relay.mockClear();
  h.upload.mockClear();
  h.relay.mockImplementation(async (...args) => {
    const [, path, init] = args;
    if (path.includes("/shares/links")) {
      if (scenario === "named grant")
        return {
          ok: true,
          supportedLinkAccess: ["view", "comment"],
          links: [h.grant],
          independentGrants: [
            {
              shareId: "s",
              grantId: "named",
              recipientUserId: "reader",
              recipientEmail: null,
              access: "view",
            },
          ],
        };
      return original(args[0], "/shares/links");
    }
    if (path.endsWith("/move-path")) {
      expect(sync).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(init?.body))).toEqual({
        from: partialChain ? "intermediate" : "app",
        to: "renamed",
        files,
        expectedSelectorJson: JSON.stringify({
          paths: partialChain ? ["intermediate"] : sharedInput ? ["app", "shared"] : ["app"],
          versionId: null,
        }),
      });
      const conflict = Object.assign(new Error("Share changed"), { status: 409 });
      if (scenario === "conflict") throw conflict;
      h.grant.selector.paths = sharedInput ? ["renamed", "shared"] : ["renamed"];
      moved = true;
      if (scenario === "already moved") throw conflict;
      return { ok: true };
    }
    if (path.endsWith("/app-publications") && init?.method !== "POST") {
      const row = {
        publicationId,
        appRoot: "app",
        sourceRevision: candidate.sourceRevision,
        active: !moved && !partialChain,
        linkCurrent: true,
        authorityRevision: moved ? 2 : 1,
        audience: "link",
        shareId: "s",
        grantId: "g",
        createdAtMs: 1,
        collectionCapability: null,
        datasetCapabilities: [],
        manifestUnavailable: false,
        ...(moved
          ? { movedToRoot: "renamed" }
          : partialChain
            ? { movedToRoot: "intermediate" }
            : {}),
      };
      return {
        publications:
          scenario === "two approved versions"
            ? [
                { ...row, publicationId: "b".repeat(64) },
                { ...row, createdAtMs: 2 },
              ]
            : [row],
        nextCursor: null,
      };
    }
    if (path.endsWith(publicationId))
      return { active: false, candidate, owner: { shareId: "s", grantId: "g", generation: 7 } };
    if (path.endsWith("/app-publications") && init?.method === "POST") {
      if (secretChanged)
        throw Object.assign(new Error("The app's secrets changed."), { status: 409 });
      if (scenario === "refused by the server")
        throw Object.assign(new Error("Refused"), { status: 403 });
      if (scenario === "unreachable") throw Object.assign(new Error("Down"), { status: 503 });
    }
    return original(...args);
  });
  const work = h.cli.follow(
    "move-test",
    "w",
    {
      sequence: 1,
      from: "app",
      to: "renamed",
      files,
      ...(partialChain ? { via: ["intermediate"] } : {}),
    },
    {
      assertCurrent() {},
      sync,
      refresh,
    },
  );
  if (scenario === "conflict") await expect(work).rejects.toThrow("Share changed");
  else if (scenario === "unreachable") await expect(work).rejects.toThrow("Down");
  else await work;
  if (scenario === "named grant") {
    expect(sync).not.toHaveBeenCalled();
    expect(h.relay.mock.calls.some(([, path]) => path.endsWith("/move-path"))).toBe(false);
  }
  const posts = h.relay.mock.calls.filter(
    ([, path, init]) => path.endsWith("/app-publications") && init?.method === "POST",
  );
  if (secretChanged) {
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]?.[2]?.body))).toMatchObject({
      movedFromPublicationId: publicationId,
    });
  } else if (scenario === "refused by the server" || scenario === "unreachable") {
    expect(posts).toHaveLength(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  } else if (
    scenario === "unchanged" ||
    scenario === "two approved versions" ||
    scenario === "already moved" ||
    partialChain ||
    scenario === "same shared input"
  ) {
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]?.[2]?.body))).toMatchObject({
      shareId: "s",
      grantId: "g",
      expectedGrantGeneration: 7,
      candidate: { appRoot: "renamed" },
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  } else {
    expect(posts).toEqual([]);
    expect(h.upload).not.toHaveBeenCalled();
  }
});
