import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { generateDatasetSchema } from "../workspaces/datasetGenerator";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import {
  APP_PUBLICATION_MAX_REQUEST_BYTES,
  parseAppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { APP_PUBLICATION_LIMITS } from "../workspaces/ownerAppPublication";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { localOwnerCliCaller } from "./localOwnerAppPublication";
import {
  createOwnerAppPublicationHandler,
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

const canvas = { reference: "A".repeat(43), generation: 7, expectedCurrentPublicationId: null };

it("reviews a canvas app that reads a list kept outside its source folder", async () => {
  const h = withDataset(harness(), true);
  h.source.set(
    "app/app.publish.json",
    Buffer.from(
      JSON.stringify({
        entryPath: "index.js",
        inputs: ["index.js"],
        packageMap: {},
        dataset: { kind: "dataset", datasetPath: "private/dataset.json", operationIds: [id(6)] },
      }),
    ),
  );
  await expect(h.invoke({ ...prepareInput, canvas })).resolves.toMatchObject({
    kind: "canvasPrepared",
  });
  expect(h.upload).not.toHaveBeenCalled();
});

it("refuses files outside the app folder before preparing a canvas review", async () => {
  const h = harness();
  h.source.set(
    "app/app.publish.json",
    Buffer.from(
      JSON.stringify({
        entryPath: "../other.js",
        inputs: ["../other.js"],
        packageMap: {},
      }),
    ),
  );
  h.source.set("other.js", Buffer.from("document.title = 'other';"));
  await expect(h.invoke({ ...prepareInput, canvas })).rejects.toThrow("inside its folder");
  expect(h.compile).not.toHaveBeenCalled();
});

it.each([
  [404, "That share is no longer available."],
  [409, "conflict"],
] as const)("explains a missing canvas app or stale list on %s", async (status, words) => {
  const h = harness();
  const preview = await h.invoke({ ...prepareInput, canvas });
  if (preview.kind !== "canvasPrepared") throw Error("Expected a canvas review");
  h.relay
    .mockResolvedValueOnce({ missing: [] })
    .mockRejectedValueOnce(Object.assign(Error(words), { status }));
  await expect(
    h.invoke({
      action: "approve",
      workspaceId: "w",
      approvalId: preview.approvalId,
      candidateDigest: preview.candidateDigest,
    }),
  ).rejects.toThrow("Check that the app has synced");
});

it("asks for a server update when the relay rejects the canvas inventory query", async () => {
  const h = harness();
  h.relayOrUnavailable.mockRejectedValueOnce(
    Object.assign(Error("Invalid publication list query."), { status: 400 }),
  );
  await expect(h.invoke({ action: "list", workspaceId: "w", canvasGrantId: "g" })).rejects.toThrow(
    "Update the sharing server",
  );
});

it("publishes the reviewed Main build for one named canvas grant without making a link", async () => {
  const h = harness();
  h.relay.mockResolvedValueOnce({ generation: 7, apps: [] });
  expect(await h.invoke({ action: "list", workspaceId: "w", canvasGrantId: "g" })).toEqual({
    kind: "canvasApps",
    generation: 7,
    apps: [],
  });
  expect(h.relay.mock.calls[0]?.[1]).toBe("/sync/w/app-publications?canvasGrantId=g");
  const prepared = await h.invoke({ ...prepareInput, canvas });
  if (prepared.kind !== "canvasPrepared") throw Error("Expected a canvas review");
  expect(prepared).toMatchObject({ shareId: "s", grantId: "g", canvas, externalNetwork: false });
  expect(h.upload).not.toHaveBeenCalled();
  h.source.set("app/index.js", Buffer.from("document.body.textContent='draft';"));
  const approval = {
    action: "approve",
    workspaceId: "w",
    approvalId: prepared.approvalId,
    candidateDigest: prepared.candidateDigest,
  };
  await expect(h.invoke(approval, 2)).rejects.toThrow(/expired/);
  const publicationId = "f".repeat(64);
  h.relay
    .mockResolvedValueOnce({ missing: [] })
    .mockResolvedValueOnce({ publicationId, authorityRevision: 1 });
  expect(await h.invoke(approval)).toEqual({
    kind: "published",
    publicationId,
    authorityRevision: 1,
  });
  const [, path, init] = h.relay.mock.calls.at(-1)!;
  expect(path).toBe("/sync/w/app-publications");
  expect(JSON.parse(String(init?.body))).toMatchObject({
    audience: "canvas",
    shareId: "s",
    grantId: "g",
    reference: canvas.reference,
    expectedGrantGeneration: 7,
    expectedCurrentPublicationId: null,
    candidate: { appRoot: "app", versionId: "main", sourceRevision: prepared.sourceRevision },
  });
  expect(h.relay.mock.calls.some(([, url]) => url.includes("/shares/links"))).toBe(false);
  await expect(h.invoke(approval)).rejects.toThrow(/expired/);
});

it("pins the recipient and previous publication through a CLI update", async () => {
  const h = harness();
  const expectedCurrentPublicationId = "e".repeat(64);
  const preview = await h.cli("w", {
    ...prepareInput,
    canvas: { ...canvas, expectedCurrentPublicationId },
  });
  if (preview.kind !== "canvasPrepared") throw Error("Expected a canvas review");
  const approval = {
    action: "approve",
    workspaceId: "w",
    approvalId: preview.approvalId,
    candidateDigest: preview.candidateDigest,
  };
  await expect(h.cli("w", { ...approval, linkReads: [] })).rejects.toThrow();
  expect(h.upload).not.toHaveBeenCalled();
  h.relay.mockResolvedValueOnce({ missing: [] }).mockRejectedValueOnce(Error("This app changed."));
  await expect(h.cli("w", approval)).rejects.toThrow("This app changed.");
  expect(JSON.parse(String(h.relay.mock.calls.at(-1)![2]?.body))).toMatchObject({
    expectedCurrentPublicationId,
    shareId: "s",
    grantId: "g",
    expectedGrantGeneration: 7,
    reference: canvas.reference,
  });
});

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
    const refused =
      'This app reads the daily work summary, so it runs only on its owner\'s computer. Share a version without "workSummary" in its app.publish.json.';
    await expect(h.prepare()).rejects.toThrow(refused);
    await expect(h.cli("w", prepareInput)).rejects.toThrow(refused);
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
    const refused = "This app sends messages to an agent, so it runs only on its owner's computer.";
    await expect(h.prepare()).rejects.toThrow(refused);
    await expect(h.cli("w", prepareInput)).rejects.toThrow(refused);
  });

  it("shares an app that calls outside services only from the window, and republishes it when it moves", async () => {
    const h = harness();
    const usage = {
      method: "GET",
      url: "https://api.example.com/usage",
      secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
    };
    h.source.set(
      "app/app.publish.json",
      Buffer.from(
        JSON.stringify({
          entryPath: "index.js",
          inputs: ["index.js"],
          packageMap: {},
          external: { usage },
        }),
      ),
    );
    await expect(h.invoke({ ...prepareInput, canvas })).rejects.toThrow(
      /without sign-in, outside services/,
    );
    await expect(h.cli("w", { ...prepareInput, canvas })).rejects.toThrow(
      /without sign-in, outside services/,
    );
    expect(h.upload).not.toHaveBeenCalled();
    await expect(h.cli("w", prepareInput)).rejects.toThrow(
      "This app calls outside services with a workspace secret. Share it in the dohc window: open the app and choose Share.",
    );
    await h.approve(await h.prepare());
    const published = () =>
      h.relay.mock.calls
        .filter(([, path, init]) => path === "/sync/w/app-publications" && init?.method === "POST")
        .map(([, , init]) => JSON.parse(String(init!.body)));
    const [first] = published();
    // The app's folder and its link moved to moved/, and the relay withdrew the old version.
    for (const name of ["app.publish.json", "index.js"]) {
      h.source.set(`moved/${name}`, h.source.get(`app/${name}`)!);
      h.source.delete(`app/${name}`);
    }
    h.grant.selector = { paths: ["moved"], versionId: null };
    const oldId = "b".repeat(64);
    const relay = h.relay.getMockImplementation()!;
    h.relay.mockImplementation(async (credentials, path, init) => {
      if (path === "/sync/w/shares/links?") return relay(credentials, "/sync/w/shares/links", init);
      if (path === "/sync/w/app-publications" && !init?.method)
        return {
          publications: [
            {
              publicationId: oldId,
              authorityRevision: 1,
              audience: "link",
              shareId: "s",
              grantId: "g",
              active: false,
              linkCurrent: true,
              collectionCapability: null,
              datasetCapabilities: [],
              manifestUnavailable: false,
              movedToRoot: "moved",
              appRoot: "app",
              sourceRevision: hash("old"),
            },
          ],
          nextCursor: null,
        };
      if (path === `/sync/w/app-publications/${oldId}`)
        return {
          candidate: first.candidate,
          active: false,
          owner: { shareId: "s", grantId: "g", generation: h.grant.generation },
        };
      return relay(credentials, path, init);
    });
    const files = (first.candidate.inputs as { path: string; sha256: string }[]).map((file) => ({
      path: `moved${file.path.slice("app".length)}`,
      sha256: file.sha256,
    }));
    await expect(
      h.cli.follow(
        "share-move:w",
        "w",
        { sequence: 1, from: "app", to: "moved", files },
        { assertCurrent() {}, sync: async () => {}, refresh: async () => {} },
      ),
    ).resolves.toBe(true);
    expect(published()[1]).toMatchObject({
      movedFromPublicationId: oldId,
      candidate: { appRoot: "moved", external: first.candidate.external },
    });
  });

  it("refuses approval of a different digest before upload", async () => {
    const h = harness(),
      prepared = await h.prepare();
    await expect(h.approve(prepared, "b".repeat(64))).rejects.toThrow("candidate changed");
    expect(h.upload).not.toHaveBeenCalled();
    await h.invoke({ action: "cancel", workspaceId: "w", approvalId: prepared.approvalId });
    await expect(h.approve(prepared)).rejects.toThrow("expired");
  });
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

  it("rejects received shares before credentials, capture, or compilation", async () => {
    const h = harness();
    h.workspace.shareView = { shareId: "received" };
    await expect(h.prepare()).rejects.toThrow("original workspace");
    expect(h.requests).toEqual([]);
    expect(h.flush).not.toHaveBeenCalled();
  });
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

it("lists and removes the people signed in to a link's apps through the server", async () => {
  const h = harness();
  const person = { appUserId: id(7), email: "ada@example.test", createdAtMs: 5 };
  h.relay.mockImplementation(async (_credentials, path, init) =>
    init?.method === "DELETE"
      ? { removed: path.endsWith(`/${id(7)}`) }
      : { users: [person], nextAppUserId: id(7) },
  );
  const people = { workspaceId: "w", shareId: "s" };
  await expect(h.invoke({ action: "users", ...people, limit: 1 })).resolves.toEqual({
    kind: "appUsers",
    users: [person],
    nextAppUserId: id(7),
  });
  expect(h.relay.mock.calls[0]![1]).toBe("/sync/w/app-users/s?limit=1");
  await h.invoke({ action: "users", ...people, afterAppUserId: id(7) });
  expect(h.relay.mock.calls[1]![1]).toBe(`/sync/w/app-users/s?limit=100&afterAppUserId=${id(7)}`);
  await expect(h.invoke({ action: "removeUser", ...people, appUserId: id(7) })).resolves.toEqual({
    kind: "appUserRemoved",
    appUserId: id(7),
  });
  expect(h.relay.mock.calls[2]![1]).toBe(`/sync/w/app-users/s/${id(7)}`);
  await expect(h.invoke({ action: "removeUser", ...people, appUserId: id(8) })).rejects.toThrow(
    "No one with that appUserId signed in to this link's apps.",
  );
});

it("requires the trusted original workspace for the link door", async () => {
  const input = { action: "createLink", workspaceId: "w", appRoot: "app", operationId: id(101) };
  const h = harness();
  await expect(h.invoke(input, -1)).rejects.toThrow("untrusted");
  h.workspace.shareView = {};
  await expect(h.invoke(input)).rejects.toThrow("original workspace");
  expect(h.relay).not.toHaveBeenCalled();
});

it("keeps Personal apps out of a workspace you own", async () => {
  const h = harness();
  for (const input of [
    { action: "personalFolder", workspaceId: "w" },
    { action: "verifyFrontend", workspaceId: "w", appRoot: "app", personal: true },
  ])
    await expect(h.invoke(input), input.action).rejects.toThrow(
      "Personal apps are for workspaces you joined and canvases shared with you. Build apps in this workspace.",
    );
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

it("lists all shared publications across a workspace when appRoot is omitted", async () => {
  const h = harness();
  const baseRow = {
    authorityRevision: 1,
    shareId: "s",
    grantId: "g",
    audience: "link" as const,
    active: true,
    linkCurrent: true,
    manifestUnavailable: false as const,
    sourceRevision: "b".repeat(64),
    collectionCapability: null,
    datasetCapabilities: [],
  };
  h.relayOrUnavailable.mockResolvedValueOnce({
    kind: "success",
    body: {
      publications: [
        { ...baseRow, publicationId: "1".repeat(64), appRoot: "apps/one" },
        { ...baseRow, publicationId: "2".repeat(64), appRoot: "apps/two" },
      ],
      nextCursor: null,
    },
  });
  const result = await h.invoke({ action: "list", workspaceId: "w" });
  expect(h.relayOrUnavailable).toHaveBeenCalledWith(
    expect.anything(),
    "/sync/w/app-publications",
    expect.anything(),
  );
  expect(result).toMatchObject({
    kind: "listed",
    publications: [
      expect.objectContaining({ appRoot: "apps/one" }),
      expect.objectContaining({ appRoot: "apps/two" }),
    ],
  });
});

it("reviewReactivation captures the live publication id so approve passes it to relay CAS", async () => {
  // Publish a baseline so we have a real candidate structure to reuse.
  const baseline = harness();
  const published = await baseline.approve(await baseline.prepare());
  if (published.kind !== "published") throw new Error("not published");
  const publishCall = baseline.relay.mock.calls.find(
    (call) =>
      call[1].endsWith("/app-publications") &&
      call[2]?.method === "POST" &&
      !call[1].includes("/reactivate"),
  );
  if (!publishCall) throw new Error("missing publish call");
  const publishBody = JSON.parse(String(publishCall[2]!.body));
  const storedPublicationId = "c".repeat(64);
  const livePublicationId = "b".repeat(64);
  const h = harness();
  const original = h.relay.getMockImplementation()!;
  let reactivateBody: Record<string, unknown> | undefined;
  h.relay.mockImplementation(async (credentials, path, init) => {
    if (path.endsWith(`/app-publications/${storedPublicationId}`) && init?.method !== "POST")
      return {
        publicationId: storedPublicationId,
        candidate: publishBody.candidate,
        active: false,
        authorityRevision: 1,
        owner: {
          workspaceId: "w",
          ownerUserId: "owner",
          shareId: "s",
          grantId: "g",
          generation: 7,
        },
      };
    if (path.includes("/app-publications?"))
      return {
        nextCursor: null,
        publications: [
          {
            publicationId: livePublicationId,
            authorityRevision: 1,
            shareId: "s",
            grantId: "g",
            appRoot: "app",
            sourceRevision: "d".repeat(64),
            audience: "link",
            active: true,
            linkCurrent: true,
            manifestUnavailable: false,
            datasetCapabilities: [],
            collectionCapability: null,
            createdAtMs: 10,
          },
        ],
      };
    if (path.endsWith(`/app-publications/${storedPublicationId}/reactivate`)) {
      reactivateBody = JSON.parse(String(init!.body));
      // Simulate relay CAS refusing when a newer version is live.
      throw Object.assign(new Error("Another version replaced this one."), { status: 409 });
    }
    return original(credentials, path, init);
  });
  const reviewed = await h.invoke({
    action: "reviewReactivation",
    workspaceId: "w",
    publicationId: storedPublicationId,
  });
  if (reviewed.kind !== "prepared") throw new Error("expected prepared");
  await expect(
    h.invoke({
      action: "approve",
      workspaceId: "w",
      approvalId: reviewed.approvalId,
      candidateDigest: reviewed.candidateDigest,
    }),
  ).rejects.toThrow();
  expect(reactivateBody).toMatchObject({ expectedCurrentPublicationId: livePublicationId });
});
