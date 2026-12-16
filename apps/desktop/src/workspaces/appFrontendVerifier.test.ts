import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import {
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  type DatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { type AppFrontendBrowserVerifyInput } from "../window/appFrontendVerifyBrowser";
import type { AppReadiness } from "@dohc/cli/app-publication";
import {
  createDiagnosticScrubber,
  createDryRunAppHost,
  resolveDryRunData,
  verifyLocalAppFrontend,
} from "./appFrontendVerifier";
import { prepareLocalAppPublication } from "./ownerAppPublication";
import { compileClosedApp } from "./closedAppCompiler";

const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const uuid = (prefix: string, n: number) =>
  `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BOOK_OP_ID = uuid("b9000000", 6);
const LIST_OP_ID = uuid("b9000000", 7);
const CANCEL_OP_ID = uuid("b9000000", 8);

const WORKSHOP_DEF: DatasetDefinition = {
  formatVersion: 1,
  datasetId: uuid("b9000000", 1),
  name: "Workshop",
  schemaPath: "workshop/schema.sql",
  operationsPath: "workshop/backend.ts",
  tables: [
    {
      tableId: uuid("b9000000", 2),
      name: "Bookings",
      sqlName: "bookings",
      primaryKey: "id",
      fields: [
        {
          fieldId: uuid("b9000000", 3),
          name: "ID",
          sqlColumn: "id",
          type: "text",
          required: true,
          unique: true,
        },
        {
          fieldId: uuid("b9000000", 4),
          name: "Name",
          sqlColumn: "name",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: uuid("b9000000", 5),
          name: "Seats",
          sqlColumn: "seats",
          type: "number",
          required: true,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: BOOK_OP_ID,
      name: "bookSeat",
      label: "Book a seat",
      tableId: uuid("b9000000", 2),
      kind: "action",
      access: "link",
      readOnly: false,
      fieldIds: [],
    },
    {
      operationId: LIST_OP_ID,
      name: "listBookings",
      label: "List bookings",
      tableId: uuid("b9000000", 2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [uuid("b9000000", 3), uuid("b9000000", 4), uuid("b9000000", 5)],
    },
    {
      operationId: CANCEL_OP_ID,
      name: "cancelBooking",
      label: "Cancel booking",
      tableId: uuid("b9000000", 2),
      kind: "action",
      access: "link",
      readOnly: false,
      fieldIds: [],
    },
  ],
};

const WORKSHOP_SCHEMA = `CREATE TABLE "bookings" ("id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL, "seats" INTEGER NOT NULL);`;
const WORKSHOP_BACKEND = `globalThis.operations = {
  bookSeat(ctx, input) {
    const seats = Number(input?.seats ?? 1);
    const taken = Number(ctx.db.query("SELECT COALESCE(SUM(seats), 0) AS t FROM bookings")[0].t);
    if (taken + seats > 8) ctx.refuse("workshop_full", "All 8 seats are booked.");
    ctx.db.execute("INSERT INTO bookings(id, name, seats) VALUES(?, ?, ?)", [ctx.requestId, String(input?.name ?? ""), seats]);
    return { id: ctx.requestId, seats };
  },
  listBookings(ctx) {
    return { rows: ctx.db.query("SELECT id, name, seats FROM bookings ORDER BY id") };
  },
  cancelBooking(ctx, input) {
    ctx.db.execute("DELETE FROM bookings WHERE name = ?", [String(input?.name ?? "")]);
    return { cancelled: true };
  },
};`;

const WORKSHOP_REVISION: DatasetRevision = (() => {
  const draft: DatasetRevision = {
    datasetId: WORKSHOP_DEF.datasetId,
    revision: 1,
    revisionSha256: "0".repeat(64),
    definitionSha256: sha(datasetDefinitionDigestContent(WORKSHOP_DEF)),
    schemaSha256: sha(WORKSHOP_SCHEMA),
    operationsSha256: sha(WORKSHOP_BACKEND),
    definition: WORKSHOP_DEF,
  };
  draft.revisionSha256 = sha(datasetRevisionDigestContent(draft));
  return draft;
})();

function makeMemoryAdapter(
  files: Record<string, string>,
  versions: string[] = [],
): VersionedLiveAdapter {
  const encode = (text: string) => new TextEncoder().encode(text);
  const workspaceRef = `mem-${Math.random()}`;
  return {
    workspace: workspaceRef,
    async listTextFileMetadata(input: { under?: string }) {
      return Object.entries(files)
        .filter(
          ([path]) => !input.under || path === input.under || path.startsWith(`${input.under}/`),
        )
        .map(([path, text]) => {
          const bytes = encode(text);
          return {
            path,
            sha256: sha(bytes),
            byteLength: bytes.byteLength,
            hasYdocMarker: false,
          };
        });
    },
    async captureSourceMetadata(input: {
      workspaceId: string;
      versionId: string;
      paths: string[];
    }) {
      versions.push(input.versionId);
      const captured = input.paths.map((path) => {
        const text = files[path];
        if (text === undefined) throw new Error(`${path} does not exist`);
        const bytes = encode(text);
        return { path, sha256: sha(bytes), byteLength: bytes.byteLength };
      });
      return {
        workspaceId: input.workspaceId,
        versionId: input.versionId,
        sourceDigest: sha(JSON.stringify(captured)),
        files: captured,
      };
    },
    async hydrateCapturedSources(metadata: {
      files: Array<{ path: string; sha256: string; byteLength: number }>;
    }) {
      return metadata.files.map((item) => ({
        ...item,
        bytes: encode(files[item.path]!),
      }));
    },
  } as unknown as VersionedLiveAdapter;
}

async function exchangeLaunchProof(url: string, observed = true) {
  const parsed = new URL(url);
  const origin = parsed.origin;
  const handoff = parsed.hash.slice(1);
  const boot = await fetch(`${origin}/bootstrap`);
  expect(boot.status).toBe(200);
  const bootHtml = await boot.text();
  expect(bootHtml.includes("__dohcVerifyObserve")).toBe(observed);
  const sessionRes = await fetch(`${origin}/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ handoff }),
  });
  expect(sessionRes.status).toBe(200);
  const { proof, html } = (await sessionRes.json()) as { proof: string; html: string };
  const backend = (body: unknown) =>
    fetch(`${origin}/backend`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "x-dohc-app-proof": proof,
      },
      body: JSON.stringify(body),
    });
  return { origin, proof, html, backend };
}

describe("verifyLocalAppFrontend", () => {
  it("scrubs host paths, loopback origins, tokens, and control characters from diagnostics", () => {
    const scrub = createDiagnosticScrubber(
      "C:\\Users\\alice\\my-workspace",
      "http://127.0.0.1:54321",
    );
    const cleaned = scrub(
      'Error at C:\\Users\\alice\\my-workspace\\apps\\a.js\nfrom http://127.0.0.1:54321/bootstrap#abc123 Bearer secret-tok token=xyz {"token":"json-secret-val"} /Users/bob/private.txt',
    );
    expect(cleaned).not.toContain("alice");
    expect(cleaned).not.toContain("127.0.0.1");
    expect(cleaned).not.toContain("secret-tok");
    expect(cleaned).not.toContain("json-secret-val");
    expect(cleaned).not.toContain("abc123");
    expect(cleaned).not.toContain("/Users/bob");
    expect(cleaned).toContain("<workspace>");
    expect(cleaned).toContain("<local-app>");
    expect(cleaned).toContain("<redacted>");
    expect(cleaned).toContain("<path>");
  });

  it("classifies missing manifest, missing input, and JS syntax errors as compile diagnostics", async () => {
    const controller = new AbortController();
    const runBrowser = vi.fn();
    const baseDeps = (files: Record<string, string>) => ({
      workspaceId: "ws-1",
      workspaceRoot: "C:\\workspace",
      signal: controller.signal,
      assertCurrent: () => {},
      flushCapture: async () => ({ deferredWrites: [] }),
      withAdapter: async <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) =>
        work(makeMemoryAdapter(files)),
      compile: (req: Parameters<typeof compileClosedApp>[0]) => compileClosedApp(req),
      compileDataset: (src: string, path: string) => compileDatasetOperations(src, path),
      datasetRuntime: {},
      approvedArtifacts: async () => ({
        revision: WORKSHOP_REVISION,
        schemaSql: WORKSHOP_SCHEMA,
        operationSource: WORKSHOP_BACKEND,
        active: true,
      }),
      hasLocalPublication: async () => true,
      workspacePublication: vi.fn(),
      verificationPublication: vi.fn(),
      runBrowser,
    });

    const noManifest = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/empty", versionId: "main" },
      baseDeps({ "apps/empty/index.html": "<!doctype html><h1>Hi</h1>" }),
    );
    expect(noManifest.ok).toBe(false);
    expect(noManifest.stage).toBe("compile");
    expect(noManifest.diagnostics[0]?.code).toBe("manifest_error");

    const newer = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "dataset-view", versionId: "main" },
      baseDeps({
        "dataset-view/app.publish.json": JSON.stringify({ version: 99, entryPath: "index.html" }),
        "dataset-view/index.html": "<!doctype html><h1>Hi</h1>",
      }),
    );
    expect(newer.diagnostics[0]).toMatchObject({
      code: "manifest_error",
      path: "dataset-view/app.publish.json",
      detail: "dataset-view needs a newer version of dohc. Update dohc to open it.",
      remedy: "Update dohc, then verify again. Keep the version in app.publish.json.",
    });

    const syntaxErr = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/bad", versionId: "main" },
      baseDeps({
        "apps/bad/app.publish.json": JSON.stringify({
          version: 1,
          entryPath: "index.html",
          inputs: ["index.html", "app.js"],
          packageMap: {},
        }),
        "apps/bad/index.html": '<!doctype html><script type="module" src="./app.js"></script>',
        "apps/bad/app.js": "const x = ;\n",
      }),
    );
    expect(syntaxErr.ok).toBe(false);
    expect(syntaxErr.stage).toBe("compile");
    expect(syntaxErr.diagnostics[0]?.code).toBe("compile_error");
    expect(syntaxErr.diagnostics[0]?.path).toBe("apps/bad/app.js");
    expect(syntaxErr.diagnostics[0]?.line).toBe(1);
    expect(runBrowser).not.toHaveBeenCalled();

    const datasetPathSyntaxErr = await verifyLocalAppFrontend(
      {
        action: "verifyFrontend",
        workspaceId: "ws-1",
        appRoot: "apps/dataset-dashboard",
        versionId: "main",
      },
      baseDeps({
        "apps/dataset-dashboard/app.publish.json": JSON.stringify({
          version: 1,
          entryPath: "index.html",
          inputs: ["index.html", "app.js"],
          packageMap: {},
        }),
        "apps/dataset-dashboard/index.html":
          '<!doctype html><script type="module" src="./app.js"></script>',
        "apps/dataset-dashboard/app.js": "const x = ;\n",
      }),
    );
    expect(datasetPathSyntaxErr.ok).toBe(false);
    expect(datasetPathSyntaxErr.diagnostics[0]?.code).toBe("compile_error");
    expect(datasetPathSyntaxErr.diagnostics[0]?.path).toBe("apps/dataset-dashboard/app.js");

    const datasetCompileErr = await verifyLocalAppFrontend(
      {
        action: "verifyFrontend",
        workspaceId: "ws-1",
        appRoot: "apps/broken-ds",
        versionId: "main",
      },
      {
        ...baseDeps({
          "workshop/dataset.json": JSON.stringify(WORKSHOP_DEF),
          "apps/broken-ds/app.publish.json": JSON.stringify({
            version: 1,
            entryPath: "index.html",
            inputs: ["index.html"],
            packageMap: {},
            dataset: {
              kind: "dataset",
              datasetPath: "workshop/dataset.json",
              revision: 1,
              revisionSha256: WORKSHOP_REVISION.revisionSha256,
              operationIds: [BOOK_OP_ID],
            },
          }),
          "apps/broken-ds/index.html": "<!doctype html><h1>Hi</h1>",
        }),
        compileDataset: async () => {
          throw new Error("Compile failed at C:\\workspace\\workshop\\backend.ts");
        },
      },
    );
    expect(datasetCompileErr.ok).toBe(false);
    expect(datasetCompileErr.stage).toBe("compile");
    expect(datasetCompileErr.diagnostics[0]?.code).toBe("dataset_binding_error");
    expect(datasetCompileErr.diagnostics[0]?.detail).not.toContain("C:\\workspace");
  });

  it("runs ephemeral dataset dry-run against real launch host with capacity refusal and unapproved op rejection", async () => {
    const controller = new AbortController();
    const files: Record<string, string> = {
      "workshop/dataset.json": JSON.stringify(WORKSHOP_DEF),
      "apps/booking/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html", "app.js"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          datasetPath: "workshop/dataset.json",
          revision: 1,
          revisionSha256: WORKSHOP_REVISION.revisionSha256,
          operationIds: [BOOK_OP_ID, CANCEL_OP_ID],
        },
      }),
      "apps/booking/index.html": '<!doctype html><script type="module" src="./app.js"></script>',
      "apps/booking/app.js": "console.log('ready');",
    };

    const result = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/booking", versionId: "main" },
      {
        workspaceId: "ws-1",
        workspaceRoot: "C:\\workspace",
        signal: controller.signal,
        assertCurrent: () => {},
        flushCapture: async () => ({ deferredWrites: [] }),
        withAdapter: async (work) => work(makeMemoryAdapter(files)),
        compile: (req) => compileClosedApp(req),
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        datasetRuntime: {},
        approvedArtifacts: async () => ({
          revision: WORKSHOP_REVISION,
          schemaSql: WORKSHOP_SCHEMA,
          operationSource: WORKSHOP_BACKEND,
          active: true,
        }),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput: AppFrontendBrowserVerifyInput) => {
          const started = await browserInput.startSession();
          try {
            const { origin, proof, backend } = await exchangeLaunchProof(started.url);

            const pending = (operation: string, request: object) =>
              backend({ id: "pending", op: "backend.attempt", operation, request });
            for (const action of ["resume", "get"]) {
              const empty = await pending("bookSeat", { action });
              expect(empty.status).toBe(200);
              expect(await empty.json()).toEqual({ attempt: null });
            }
            expect((await pending("listBookings", { action: "resume" })).status).toBe(404);
            expect(
              browserInput.consumeBackendHint("backend.attempt", "listBookings")?.reasonCode,
            ).toBe("operation_not_approved");
            expect(
              (await pending("bookSeat", { action: "save", idempotencyKey: "example", input: {} }))
                .status,
            ).toBe(404);

            const okRes = await backend({
              id: "r1",
              op: "backend.invoke",
              operation: "bookSeat",
              idempotencyKey: "k1",
              input: { name: "Ada", seats: 5 },
            });
            expect(okRes.status).toBe(200);
            expect(await okRes.json()).toMatchObject({ result: { seats: 5 }, replayed: false });

            const replayRes = await backend({
              id: "r2",
              op: "backend.invoke",
              operation: "bookSeat",
              idempotencyKey: "k1",
              input: { name: "Ada", seats: 5 },
            });
            expect(replayRes.status).toBe(200);
            expect(await replayRes.json()).toMatchObject({ replayed: true });

            // Reusing the same idempotencyKey on a different write operation must fail like the live journal.
            const crossOpConflict = await backend({
              id: "r2b",
              op: "backend.invoke",
              operation: "cancelBooking",
              idempotencyKey: "k1",
              input: { name: "Ada" },
            });
            expect(crossOpConflict.status).toBe(404);
            expect(
              browserInput.consumeBackendHint("backend.invoke", "cancelBooking"),
            ).toMatchObject({
              reasonCode: "runtime_error",
              diagnosticCode: "broker_runtime_error",
            });

            const fullRes = await backend({
              id: "r3",
              op: "backend.invoke",
              operation: "bookSeat",
              idempotencyKey: "k2",
              input: { name: "Bob", seats: 4 },
            });
            expect(fullRes.status).toBe(200);
            expect(fullRes.headers.get("x-dohc-app-refusal")).toBe("1");
            expect(await fullRes.json()).toEqual({
              code: "workshop_full",
              message: "All 8 seats are booked.",
            });

            const unapprovedRes = await backend({
              id: "r4",
              op: "backend.invoke",
              operation: "listBookings",
              idempotencyKey: "k3",
              input: {},
            });
            expect(unapprovedRes.status).toBe(404);
            expect(browserInput.consumeBackendHint("backend.invoke", "listBookings")).toMatchObject(
              {
                reasonCode: "operation_not_approved",
                diagnosticCode: "broker_operation_not_approved",
              },
            );

            const uploadMeta = {
              id: "r5",
              op: "backend.upload",
              idempotencyKey: "k4",
              name: "a.txt",
              contentType: "text/plain",
              byteLength: 1,
            };
            const uploadRes = await fetch(new URL("/backend", started.url), {
              method: "POST",
              headers: {
                origin,
                "content-type": "application/octet-stream",
                "x-dohc-app-proof": proof,
                "x-dohc-app-meta": encodeURIComponent(JSON.stringify(uploadMeta)),
              },
              body: Buffer.from("a"),
            });
            expect(uploadRes.status).toBe(404);
            expect(browserInput.consumeBackendHint("backend.upload", undefined)).toMatchObject({
              reasonCode: "unsupported_in_dry_run",
              diagnosticCode: "broker_unsupported_in_dry_run",
            });
          } finally {
            await started.stop();
          }

          return {
            ok: true,
            stage: "complete",
            startupOk: true,
            stepsOk: true,
            handshake: { delivered: true, messageCount: 6 },
            brokerCalls: [],
            steps: [],
            diagnostics: [],
            externalRequestsBlocked: 0,
          };
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.target).toMatchObject({ kind: "candidate", appRoot: "apps/booking" });
  });
});

describe("createDryRunAppHost", () => {
  const files: Record<string, string> = {
    "workshop/dataset.json": JSON.stringify(WORKSHOP_DEF),
    "apps/booking/app.publish.json": JSON.stringify({
      version: 1,
      entryPath: "index.html",
      inputs: ["index.html", "app.js"],
      packageMap: {},
      dataset: {
        kind: "dataset",
        datasetPath: "workshop/dataset.json",
        revision: 1,
        revisionSha256: WORKSHOP_REVISION.revisionSha256,
        operationIds: [BOOK_OP_ID],
      },
    }),
    "apps/booking/index.html": '<!doctype html><script type="module" src="./app.js"></script>',
    "apps/booking/app.js": "console.log('ready');",
  };
  const approved = {
    revision: WORKSHOP_REVISION,
    schemaSql: WORKSHOP_SCHEMA,
    operationSource: WORKSHOP_BACKEND,
    active: true,
  };
  const prepare = (signal: AbortSignal) =>
    prepareLocalAppPublication(
      { workspaceId: "ws-1", appRoot: "apps/booking", versionId: "main" },
      {
        deferredWrites: [],
        adapter: makeMemoryAdapter(files),
        signal,
        assertCurrent: () => {},
        compile: (req) => compileClosedApp(req),
        resolveDatasetRevision: async () => WORKSHOP_REVISION,
      },
    );

  it("gives each preview its own empty Collection that closing throws away", async () => {
    const controller = new AbortController();
    const { candidate, files: built } = await prepare(controller.signal);
    const { resolvedDatasets } = await resolveDryRunData(candidate, {
      workspaceId: "ws-1",
      signal: controller.signal,
      assertCurrent: () => {},
      approvedArtifacts: async () => approved,
      withAdapter: async (work) => work(makeMemoryAdapter(files)),
    });
    const open = () =>
      createDryRunAppHost({
        candidate,
        files: built,
        resolvedDatasets,
        datasetRuntime: {},
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        signal: controller.signal,
        assertCurrent: () => {},
      });
    const book = async (dryRun: Awaited<ReturnType<typeof open>>, seats: number) => {
      const url = await dryRun.host.launch(dryRun.publicationId, controller.signal);
      const { backend } = await exchangeLaunchProof(url, false);
      const response = await backend({
        id: `r${seats}`,
        op: "backend.invoke",
        operation: "bookSeat",
        idempotencyKey: `k${seats}`,
        input: { name: "Ada", seats },
      });
      return {
        refused: response.headers.get("x-dohc-app-refusal") === "1",
        ...(await response.json()),
      };
    };

    const first = await open();
    try {
      expect(await book(first, 5)).toMatchObject({ refused: false, result: { seats: 5 } });
      expect(await book(first, 4)).toMatchObject({ refused: true, code: "workshop_full" });
    } finally {
      await first.close();
    }
    await expect(first.host.launch(first.publicationId, controller.signal)).rejects.toThrow();

    const second = await open();
    try {
      expect(await book(second, 5)).toMatchObject({ refused: false, result: { seats: 5 } });
    } finally {
      await second.close();
    }
  });

  it("refuses a Collection whose approved version is not the one the app was built for", async () => {
    const controller = new AbortController();
    const { candidate, files: built } = await prepare(controller.signal);
    const compileDataset = vi.fn(async (src: string, path: string) =>
      compileDatasetOperations(src, path),
    );
    const open = (revision: typeof WORKSHOP_REVISION) =>
      createDryRunAppHost({
        candidate,
        files: built,
        resolvedDatasets: new Map([[WORKSHOP_REVISION.datasetId, { ...approved, revision }]]),
        datasetRuntime: {},
        compileDataset,
        signal: controller.signal,
        assertCurrent: () => {},
      });
    await expect(open({ ...WORKSHOP_REVISION, revision: 2 })).rejects.toThrow(
      /changed since this app was built/,
    );
    await expect(open({ ...WORKSHOP_REVISION, revisionSha256: "0".repeat(64) })).rejects.toThrow(
      /changed since this app was built/,
    );
    expect(compileDataset).not.toHaveBeenCalled();
  });

  const readOnly = (candidate: Awaited<ReturnType<typeof prepare>>["candidate"]) => ({
    ...candidate,
    capabilities: candidate.capabilities.map((cap) =>
      cap.kind === "dataset"
        ? {
            ...cap,
            operationIds: [LIST_OP_ID],
            operations: [
              {
                operationId: LIST_OP_ID,
                name: "listBookings",
                access: "owner" as const,
                readOnly: true,
              },
            ],
          }
        : cap,
    ),
  });

  it("stops before the app starts when a seed step fails, and a member seeds only with actions they hold", async () => {
    const controller = new AbortController();
    const { candidate, files: built } = await prepare(controller.signal);
    const member = {
      memberId: "m1",
      collections: [
        { datasetId: WORKSHOP_REVISION.datasetId, access: "edit", operations: ["listBookings"] },
      ],
    } as unknown as AppReadiness["members"][number];
    const open = (
      seed: NonNullable<Parameters<typeof createDryRunAppHost>[0]["seed"]>,
      asMember?: typeof member,
    ) =>
      createDryRunAppHost({
        candidate: readOnly(candidate),
        files: built,
        resolvedDatasets: new Map([[WORKSHOP_REVISION.datasetId, approved]]),
        datasetRuntime: {},
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        signal: controller.signal,
        assertCurrent: () => {},
        seed,
        ...(asMember ? { member: asMember } : {}),
      });
    await expect(open([{ kind: "invoke", operation: "nope" }])).rejects.toThrow(
      'Seed step 1: "nope" is not an action that adds or changes rows.',
    );
    await expect(open([{ kind: "invoke", operation: "listBookings" }])).rejects.toThrow(
      'Seed step 1: "listBookings" is not an action',
    );
    await expect(
      open([
        { kind: "invoke", operation: "bookSeat", input: { name: "Ada", seats: 5 } },
        { kind: "invoke", operation: "bookSeat", input: { name: "Bo", seats: 5 } },
      ]),
    ).rejects.toThrow("Seed step 2: All 8 seats are booked.");
    await expect(
      open([{ kind: "invoke", operation: "bookSeat", input: { seats: 1 } }], member),
    ).rejects.toThrow('Seed step 1: This member cannot run "bookSeat".');
    await expect(open([{ kind: "record", fields: { Name: "Ada" } }])).rejects.toThrow(
      "Seed step 1: This app has no document Collection to add records to.",
    );

    const runBrowser = vi.fn();
    const result = await verifyLocalAppFrontend(
      {
        action: "verifyFrontend",
        workspaceId: "ws-1",
        appRoot: "apps/booking",
        versionId: "main",
        seed: [{ kind: "invoke", operation: "nope" }],
      },
      {
        workspaceId: "ws-1",
        workspaceRoot: "C:\\workspace",
        signal: controller.signal,
        assertCurrent: () => {},
        flushCapture: async () => ({ deferredWrites: [] }),
        withAdapter: async (work) => work(makeMemoryAdapter(files)),
        compile: (req) => compileClosedApp(req),
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        datasetRuntime: {},
        approvedArtifacts: async () => approved,
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser,
      },
    );
    expect(runBrowser).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      stage: "runtime",
      diagnostics: [
        {
          code: "seed_error",
          severity: "error",
          detail: 'Seed step 1: "nope" is not an action that adds or changes rows.',
        },
      ],
    });
  });
});
