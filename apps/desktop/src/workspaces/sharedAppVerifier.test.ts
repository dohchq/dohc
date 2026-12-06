import { expect, it, vi } from "vitest";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { createOwnerAppPublicationHandler } from "../ipc/ownerAppPublicationIpc";
import { OwnerAppPublicationResult } from "../ipc/ownerAppPublicationContract";
import type { AppFrontendBrowserVerifyInput } from "../window/appFrontendVerifyBrowser";
import { compileClosedApp } from "./closedAppCompiler";
import { PREVIEW_READ_ONLY } from "./localPreviewStore";
import { createSharedAppVerifier } from "./sharedAppVerifier";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const trips: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Trips",
  schemaPath: "trips/schema.sql",
  operationsPath: "trips/actions.js",
  tables: [
    {
      tableId: id(2),
      name: "Trips",
      sqlName: "trips",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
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
  operations: (
    [
      ["read", "helper", "read"],
      ["edit", "helper", "edit"],
      ["audit", "owner", "read"],
      ["whoami", "helper", "read"],
      ["add", "helper", "create"],
    ] as const
  ).map(([name, access, kind], index) => ({
    operationId: id(5 + index),
    name,
    label: name,
    tableId: id(2),
    kind,
    access,
    readOnly: kind === "read",
    fieldIds: kind === "read" ? [id(3), id(4)] : kind === "create" ? [id(3), id(4)] : [id(4)],
  })),
};

const app = (
  declaration: Record<string, unknown>,
  main = "document.body.textContent = 'trip';",
) => [
  [
    "trip/app.publish.json",
    JSON.stringify({
      version: 1,
      entryPath: "main.ts",
      inputs: ["main.ts"],
      packageMap: {},
      ...declaration,
    }),
  ],
  ["trip/main.ts", main],
];

function receivedShare(options: {
  paths: string[];
  access?: "view" | "comment" | "edit";
  versionId?: string | null;
  files: string[][];
  wholeWorkspace?: true;
  /** The share ended, or its marker lost the account that opened it. */
  state?: "ended" | "damaged";
  /** Action names to run through backend.invoke, or raw broker requests. */
  invoke?: (string | Record<string, unknown>)[];
  without?: string[];
  settle?: (sources: Map<string, string>) => Promise<{ deferredWrites: readonly string[] }>;
}) {
  const sources = new Map<string, string>([
    ["trips/dataset.json", JSON.stringify(trips)],
    ["trips/schema.sql", "CREATE TABLE trips(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);"],
    [
      "trips/actions.js",
      `globalThis.operations={read(ctx){const rows=ctx.db.query('SELECT id,name FROM trips');return {rows,count:rows.length,nextCursor:null};},edit(ctx){return {access:ctx.caller.access};},whoami(ctx){return {caller:ctx.caller.kind,access:ctx.caller.access};},add(){return {added:true};},audit(){return {rows:[],count:0,nextCursor:null};}};`,
    ],
    ["signups/collection.yaml", "version: 1\nname: Signups\nfields:\n  Name:\n    type: text\n"],
    ...(options.files as [string, string][]),
  ]);
  for (const path of options.without ?? []) sources.delete(path);
  const shareView = {
    shareId: "s",
    recipientUserId: options.state === "damaged" ? undefined : "ana",
    ended: options.state === "ended",
    relayUrl: "https://relay.invalid",
    grantedSelector: options.wholeWorkspace
      ? { paths: [], versionId: null, access: "edit", wholeWorkspace: true }
      : {
          paths: options.paths,
          versionId: options.versionId ?? null,
          access: options.access ?? "edit",
        },
  };
  const workspace = { workspaceId: "local", shareView, rootPath: "D:/Shared/ws" };
  const operation = { workspace, signal: new AbortController().signal, assertCurrent() {} };
  const requests: unknown[] = [];
  const adapter = sourceCaptureAdapter(sources, {
    workspaceId: "local",
    onRequest(method, params) {
      requests.push([method, params]);
      // Whatever version a share pins, its files sit in this device's Main.
      if (params.versionId !== undefined && params.versionId !== "main")
        throw new Error(`Version ${String(params.versionId)} is not on this device.`);
    },
  });
  const relay = vi.fn(async () => {
    throw new Error("A received share's verification reaches no server.");
  });
  const compile = vi.fn((request: Parameters<typeof compileClosedApp>[0]) =>
    compileClosedApp(request),
  );
  const calls: unknown[] = [];
  const runBrowser = vi.fn(async (input: AppFrontendBrowserVerifyInput) => {
    const started = await input.startSession();
    try {
      const url = new URL(started.url);
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(url.origin + path, {
          method: "POST",
          headers: { origin: url.origin, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const { proof } = (await (await post("/session", { handoff: url.hash.slice(1) })).json()) as {
        proof: string;
      };
      for (const call of options.invoke ?? []) {
        const body =
          typeof call === "string"
            ? { id: call, op: "backend.invoke", operation: call, idempotencyKey: call, input: {} }
            : { id: "raw", ...call };
        const response = await post("/backend", body, { "x-dohc-app-proof": proof });
        // A refused call answers with the verifier's hint, as the report would show it.
        calls.push(
          response.ok
            ? await response.json()
            : input.consumeBackendHint(String(body.op), typeof call === "string" ? call : undefined)
                ?.detail,
        );
      }
    } finally {
      await started.stop();
    }
    return {
      ok: true,
      stage: "complete" as const,
      startupOk: true,
      stepsOk: true,
      handshake: { delivered: true, messageCount: 1 },
      brokerCalls: [],
      steps: [],
      diagnostics: [],
      externalRequestsBlocked: 0,
    };
  });
  const personalPublication = vi.fn(async () => null);
  const publish = createOwnerAppPublicationHandler<string, typeof workspace, typeof operation>({
    sharesChanged() {},
    callerKey: (caller) => caller,
    withWorkspaceOperation: (_caller, _workspaceId, work) => work(operation),
    remoteForWorkspace: relay,
    currentCredentialGeneration: () => 1,
    flushCapture: relay,
    withAdapter: async (_workspace, work) => work(adapter),
    compile,
    relayJson: relay,
    relayJsonOrUnavailable: relay,
    upload: relay,
    localPublication: relay,
    personalPublication,
    sharedVerifyFrontend: createSharedAppVerifier<typeof workspace>({
      withAdapter: async (_workspace, work) => work(adapter),
      compile,
      verify: () => ({
        compileDataset: async (source, path) => compileDatasetOperations(source, path),
        datasetRuntime: {},
        runBrowser,
      }),
      ...(options.settle ? { settle: () => options.settle!(sources) } : {}),
    }),
  });
  const invoke = async (request: Record<string, unknown>) =>
    OwnerAppPublicationResult.parse(
      await publish("ana-cli", { workspaceId: "local", ...request }, null),
    );
  return { invoke, relay, compile, runBrowser, calls, requests, personalPublication };
}

const reads = (operations: string[], extra: Record<string, unknown> = {}) => ({
  dataset: { kind: "dataset", datasetPath: "trips/dataset.json", operations, ...extra },
});
const form = app({
  collection: {
    kind: "collection-create",
    collectionPath: "../signups",
    allowedFields: ["Name"],
    requiredFields: ["Name"],
    readFields: ["Name"],
  },
});
const create = { op: "collection.create", idempotencyKey: "k", fields: { Name: "Ada" } };

it("verifies a received share's app offline against the share's Collection rules, as a member at the share's level", async () => {
  const edit = receivedShare({
    paths: ["trip", "trips"],
    files: app(reads(["whoami", "edit"])),
    invoke: ["whoami", "edit"],
  });
  const result = await edit.invoke({ action: "verifyFrontend", appRoot: "trip" });
  expect(result).toMatchObject({
    kind: "frontendVerified",
    ok: true,
    target: { kind: "candidate", appRoot: "trip" },
    diagnostics: [{ code: "collection_rules_as_shared", severity: "warning" }],
  });
  expect(edit.calls).toEqual([
    expect.objectContaining({ result: { caller: "named", access: "edit" } }),
    expect.objectContaining({ result: { access: "edit" } }),
  ]);
  expect(edit.personalPublication).toHaveBeenCalledOnce();
  expect(edit.relay).not.toHaveBeenCalled();

  const view = receivedShare({
    paths: ["trip", "trips"],
    access: "view",
    files: app(reads(["whoami"])),
    invoke: ["whoami"],
  });
  expect(await view.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  expect(view.calls[0]).toMatchObject({ result: { caller: "named", access: "view" } });
  expect(view.relay).not.toHaveBeenCalled();
}, 60_000);

it("refuses a received share app's owner actions, and its changes on a View share", async () => {
  for (const [access, operations, refusal] of [
    ["view", ["read", "edit"], /edit changes records, and you can only view Trips/],
    ["edit", ["audit"], /audit is not an action you can use in Trips/],
  ] as const) {
    const share = receivedShare({
      paths: ["trip", "trips"],
      access,
      files: app(reads([...operations])),
    });
    expect(await share.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
      ok: false,
      diagnostics: [{ detail: expect.stringMatching(refusal) }],
    });
    expect(share.runBrowser).not.toHaveBeenCalled();
  }
}, 60_000);

it("compiles a received share's app before reporting that its Collection rules aren't in the share", async () => {
  for (const paths of [["trip"], ["trip", "trips/dataset.json"]]) {
    // The rules files exist on this device, but outside what the share grants.
    const share = receivedShare({ paths, files: app(reads(["read"])) });
    expect(await share.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
      ok: false,
      stage: "compile",
      diagnostics: [
        {
          code: "collection_rules_not_shared",
          severity: "error",
          detail: expect.stringMatching(/^Frontend compiled/),
        },
      ],
    });
    expect(share.compile).toHaveBeenCalledOnce();
    expect(share.runBrowser).not.toHaveBeenCalled();
  }
  const broken = receivedShare({ paths: ["trip"], files: app(reads(["read"]), "const = ;") });
  expect(await broken.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "compile_error" }],
  });
}, 60_000);

it("verifies a received share's document Collection app only when the share holds its collection.yaml", async () => {
  const shared = receivedShare({ paths: ["trip", "signups"], files: form });
  expect(await shared.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  const hidden = receivedShare({ paths: ["trip"], files: form });
  expect(await hidden.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    diagnostics: [{ code: "collection_rules_not_shared" }],
  });
  expect(hidden.compile).toHaveBeenCalledOnce();
  // The share covers the folder, but the file isn't on this device.
  const absent = receivedShare({
    paths: ["trip", "signups"],
    files: form,
    without: ["signups/collection.yaml"],
  });
  expect(await absent.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    stage: "compile",
    diagnostics: [{ code: "collection_rules_not_shared" }],
  });
  expect(absent.compile).toHaveBeenCalledOnce();
}, 60_000);

it("tests collection.create only with Edit on an unpinned share of the Collection's folder", async () => {
  const refused = "This share doesn't give Edit access to the Collection's folder.";
  for (const [access, paths, answer] of [
    ["view", ["trip", "signups"], refused],
    ["comment", ["trip", "signups"], refused],
    ["edit", ["trip", "signups/collection.yaml"], refused],
    ["edit", ["trip", "signups"], expect.objectContaining({ kind: "accepted" })],
  ] as const) {
    const share = receivedShare({ paths: [...paths], access, files: form, invoke: [create] });
    expect(await share.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
      ok: true,
    });
    expect(share.calls).toEqual([answer]);
  }
}, 60_000);

it("verifies a pinned share's app from this device's Main, read-only", async () => {
  // The relay pins only View and Comment shares. The app's writes still bind, and fail when called.
  const pinned = receivedShare({
    paths: ["trip", "trips"],
    access: "view",
    versionId: id(90),
    files: app(reads(["read", "edit"])),
    invoke: ["read", "edit"],
  });
  expect(await pinned.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
    target: { kind: "candidate", appRoot: "trip" },
  });
  expect(pinned.calls).toEqual([
    expect.objectContaining({ result: { rows: [], count: 0, nextCursor: null } }),
    PREVIEW_READ_ONLY,
  ]);
  const signups = receivedShare({
    paths: ["trip", "signups"],
    access: "view",
    versionId: id(90),
    files: form,
    invoke: [create],
  });
  expect(await signups.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  expect(signups.calls).toEqual([PREVIEW_READ_ONLY]);
}, 60_000);

it("reads no Collection outside the share to find the app's one", async () => {
  const share = receivedShare({
    paths: ["trip", "trips"],
    files: [
      ...app(reads(["read"])),
      ["other/dataset.json", JSON.stringify({ ...trips, datasetId: id(70), name: "Unshared" })],
    ],
  });
  expect(await share.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  expect(JSON.stringify(share.requests)).not.toContain("other/");
}, 60_000);

it("verifies a received share's app granted file by file, without its folder", async () => {
  const files = app(reads(["read"]));
  const byFile = receivedShare({
    paths: ["trip/app.publish.json", "trip/main.ts", "trips"],
    files,
  });
  expect(await byFile.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  const noManifest = receivedShare({ paths: ["trip/main.ts", "trips"], files });
  expect(await noManifest.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    diagnostics: [{ detail: expect.stringMatching(/outside this link's shared files/) }],
  });
}, 60_000);

it("keeps a received share app's createFields and ignores its linkReads", async () => {
  for (const declaration of [
    reads(["read", "add"], { createFields: [{ operation: "add", fields: ["Name"] }] }),
    {
      dataset: {
        kind: "dataset",
        datasetPath: "trips/dataset.json",
        operationIds: [id(5)],
        linkReads: [{ operationId: id(5), fieldIds: [id(3), id(4)] }],
      },
    },
  ]) {
    const share = receivedShare({ paths: ["trip", "trips"], files: app(declaration) });
    expect(await share.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
      ok: true,
    });
  }
  // As owner verification does, createFields must name a create action and its own fields.
  const invalid = receivedShare({
    paths: ["trip", "trips"],
    files: app(
      reads(["read", "edit"], { createFields: [{ operation: "edit", fields: ["Name"] }] }),
    ),
  });
  expect(await invalid.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    diagnostics: [{ detail: expect.stringMatching(/createFields must reference a "create"/) }],
  });
}, 60_000);

it("takes no change from a received share that ended or whose record is damaged", async () => {
  for (const state of ["ended", "damaged"] as const) {
    const records = receivedShare({
      paths: ["trip", "trips"],
      state,
      files: app(reads(["whoami", "edit"])),
    });
    expect(await records.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
      ok: false,
      diagnostics: [{ detail: expect.stringMatching(/you can only view Trips/) }],
    });
    const signups = receivedShare({
      paths: ["trip", "signups"],
      state,
      files: form,
      invoke: [create],
    });
    expect(await signups.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
      ok: true,
    });
    expect(signups.calls).toEqual([
      "This share doesn't give Edit access to the Collection's folder.",
    ]);
  }
  const viewMain = receivedShare({
    paths: ["trip", "trips"],
    access: "view",
    versionId: "main",
    files: app(reads(["whoami", "edit"])),
  });
  expect(await viewMain.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    diagnostics: [{ detail: expect.stringMatching(/you can only view Trips/) }],
  });
}, 60_000);

it("leaves out files under the app's folder that a share granted file by file doesn't hold", async () => {
  // Without inputs, the app is every file in its folder the share holds.
  const manifest = (declaration: Record<string, unknown>) => [
    "trip/app.publish.json",
    JSON.stringify({ version: 1, entryPath: "main.ts", ...declaration }),
  ];
  const files = [
    ["trip/main.ts", "document.body.textContent = 'trip';"],
    ["trip/notes.ts", "export const notes = 'not shared';"],
    ["trip/dataset.json", JSON.stringify({ ...trips, datasetId: id(71), name: "Unshared" })],
  ];
  const paths = ["trip/app.publish.json", "trip/main.ts"];
  const plain = receivedShare({ paths, files: [manifest({}), ...files] });
  expect(await plain.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  const bound = receivedShare({
    paths,
    files: [
      manifest({
        dataset: { kind: "dataset", datasetPath: "trip/dataset.json", operations: ["read"] },
      }),
      ...files,
    ],
  });
  expect(await bound.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    stage: "compile",
    diagnostics: [{ code: "collection_rules_not_shared" }],
  });
  expect(bound.compile).toHaveBeenCalledOnce();
}, 60_000);

it("verifies a received share's app with no Collection", async () => {
  const share = receivedShare({ paths: ["trip"], files: app({}) });
  expect(await share.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
    diagnostics: [],
  });
}, 60_000);

it("settles local edits before capturing sources on an active Edit share only", async () => {
  const settled = vi.fn(async (sources: Map<string, string>) => {
    sources.set("trip/main.ts", "document.body.textContent = 'updated';");
    return { deferredWrites: [] };
  });
  const edit = receivedShare({
    paths: ["trip"],
    files: app({}, "document.body.textContent = 'stale';"),
    settle: settled,
  });
  expect(await edit.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  expect(settled).toHaveBeenCalledOnce();
  const compiledSource = new TextDecoder().decode(
    edit.compile.mock.calls[0]![0].inputs.find((file) => file.path === "trip/main.ts")?.bytes,
  );
  expect(compiledSource).toContain("updated");

  const deferred = receivedShare({
    paths: ["trip"],
    files: app({}),
    settle: async () => ({ deferredWrites: ["trip/main.ts"] }),
  });
  expect(await deferred.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    stage: "compile",
  });
  expect(deferred.compile).not.toHaveBeenCalled();

  const viewSettle = vi.fn(async () => ({ deferredWrites: [] }));
  const view = receivedShare({
    paths: ["trip"],
    access: "view",
    files: app({}),
    settle: viewSettle,
  });
  expect(await view.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: true,
  });
  expect(viewSettle).not.toHaveBeenCalled();
}, 60_000);

it("refuses everything else a received share asks of app publication", async () => {
  const share = receivedShare({ paths: ["trip"], versionId: id(90), files: app({}) });
  const hash = "a".repeat(64);
  for (const [request, refusal] of [
    [{ action: "verifyFrontend", publicationId: hash }, /by appRoot/],
    [{ action: "verifyFrontend", publicationId: hash, memberId: "member" }, /by appRoot/],
    [{ action: "verifyFrontend", appRoot: "trip", versionId: id(91) }, /holds version/],
    [{ action: "prepareLocal", appRoot: "trip" }, /Only the original workspace/],
    [
      { action: "approve", approvalId: id(92), candidateDigest: hash },
      /Only the original workspace/,
    ],
    [{ action: "createLink", appRoot: "trip", operationId: id(93) }, /Only the original workspace/],
  ] as const)
    await expect(share.invoke(request)).rejects.toThrow(refusal);
  const joined = receivedShare({ paths: [], wholeWorkspace: true, files: app({}) });
  await expect(joined.invoke({ action: "verifyFrontend", appRoot: "trip" })).rejects.toThrow(
    /Only the original workspace/,
  );
  const external = receivedShare({
    paths: ["trip"],
    files: app({
      external: {
        usage: {
          method: "GET",
          url: "https://api.example.com/v1/usage",
          secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
        },
      },
    }),
  });
  expect(await external.invoke({ action: "verifyFrontend", appRoot: "trip" })).toMatchObject({
    ok: false,
    diagnostics: [{ detail: expect.stringMatching(/does not run external service calls/) }],
  });
  expect(share.relay).not.toHaveBeenCalled();
}, 60_000);
