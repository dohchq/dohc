import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { compileDatasetOperations } from "@dohc/app-backend-runtime/dataset-compiler";
import {
  datasetDefinitionDigestContent,
  datasetRevisionDigestContent,
  parseAppDatasetCapability,
  type DatasetDefinition,
  type DatasetRevision,
} from "@dohc/security-contract/dataset";
import type { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import {
  unmatchedExpectations,
  type AppFrontendBrowserVerifyInput,
} from "../window/appFrontendVerifyBrowser";
import type { AppReadiness } from "@dohc/cli/app-publication";
import {
  CollectionRulesUnavailableError,
  createDiagnosticScrubber,
  createDryRunAppHost,
  resolveDryRunData,
  verifyLocalAppFrontend,
  type VerifyLocalAppFrontendDeps,
} from "./appFrontendVerifier";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { prepareLocalAppPublication } from "./ownerAppPublication";
import { generateDatasetSchema } from "./datasetGenerator";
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

  it("isolates multi-Collection dry-run databases by dataset alias and rejects missing or unknown aliases", async () => {
    const controller = new AbortController();
    const notesIdField = uuid("b9300000", 3);
    const notesTextField = uuid("b9300000", 4);
    const addNoteOp = uuid("b9300000", 6);
    const listNotesOp = uuid("b9300000", 7);
    const notesDef: DatasetDefinition = {
      formatVersion: 1,
      datasetId: uuid("b9300000", 1),
      name: "Notes",
      schemaPath: "notes/schema.sql",
      operationsPath: "notes/backend.ts",
      tables: [
        {
          tableId: uuid("b9300000", 2),
          name: "Notes",
          sqlName: "notes",
          primaryKey: "id",
          fields: [
            {
              fieldId: notesIdField,
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
            },
            {
              fieldId: notesTextField,
              name: "Body",
              sqlColumn: "body",
              type: "text",
              required: true,
              unique: false,
            },
          ],
        },
      ],
      operations: [
        {
          operationId: addNoteOp,
          name: "addNote",
          label: "Add note",
          tableId: uuid("b9300000", 2),
          kind: "action",
          access: "owner",
          readOnly: false,
          fieldIds: [],
        },
        {
          operationId: listNotesOp,
          name: "listNotes",
          label: "List notes",
          tableId: uuid("b9300000", 2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [notesIdField, notesTextField],
        },
      ],
    };
    const notesSchema = `CREATE TABLE "notes" ("id" TEXT PRIMARY KEY NOT NULL, "body" TEXT NOT NULL);`;
    const notesBackend = `globalThis.operations = {
      addNote(ctx, input) {
        ctx.db.execute("INSERT INTO notes(id, body) VALUES(?, ?)", [ctx.requestId, String(input?.body ?? "")]);
        return { id: ctx.requestId };
      },
      listNotes(ctx) {
        return { rows: ctx.db.query("SELECT id, body FROM notes ORDER BY id") };
      },
    };`;
    const notesRev: DatasetRevision = (() => {
      const draft: DatasetRevision = {
        datasetId: notesDef.datasetId,
        revision: 1,
        revisionSha256: "0".repeat(64),
        definitionSha256: sha(datasetDefinitionDigestContent(notesDef)),
        schemaSha256: sha(notesSchema),
        operationsSha256: sha(notesBackend),
        definition: notesDef,
      };
      draft.revisionSha256 = sha(datasetRevisionDigestContent(draft));
      return draft;
    })();
    const files: Record<string, string> = {
      "workshop/dataset.json": JSON.stringify(WORKSHOP_DEF),
      "notes/dataset.json": JSON.stringify(notesDef),
      "apps/multi/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
        datasets: {
          bookings: {
            kind: "dataset",
            datasetPath: "workshop/dataset.json",
            revision: 1,
            revisionSha256: WORKSHOP_REVISION.revisionSha256,
            operationIds: [BOOK_OP_ID, LIST_OP_ID],
          },
          notes: {
            kind: "dataset",
            datasetPath: "notes/dataset.json",
            revision: 1,
            revisionSha256: notesRev.revisionSha256,
            operationIds: [addNoteOp, listNotesOp],
          },
        },
      }),
      "apps/multi/index.html": "<!doctype html><h1>Multi</h1>",
    };

    const result = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/multi", versionId: "main" },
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
        approvedArtifacts: async (datasetId) =>
          datasetId === WORKSHOP_DEF.datasetId
            ? {
                revision: WORKSHOP_REVISION,
                schemaSql: WORKSHOP_SCHEMA,
                operationSource: WORKSHOP_BACKEND,
                active: true,
              }
            : {
                revision: notesRev,
                schemaSql: notesSchema,
                operationSource: notesBackend,
                active: true,
              },
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput) => {
          const started = await browserInput.startSession();
          try {
            const { backend } = await exchangeLaunchProof(started.url);

            const noAlias = await backend({
              id: "m1",
              op: "backend.invoke",
              operation: "bookSeat",
              idempotencyKey: "m-k1",
              input: { name: "Ada", seats: 1 },
            });
            expect(noAlias.status).toBe(404);
            expect(browserInput.consumeBackendHint("backend.invoke", "bookSeat")).toMatchObject({
              reasonCode: "operation_not_approved",
              diagnosticCode: "broker_operation_not_approved",
            });

            const badAlias = await backend({
              id: "m2",
              op: "backend.invoke",
              dataset: "unknown",
              operation: "bookSeat",
              idempotencyKey: "m-k2",
              input: { name: "Ada", seats: 1 },
            });
            expect(badAlias.status).toBe(404);
            expect(browserInput.consumeBackendHint("backend.invoke", "bookSeat")).toMatchObject({
              reasonCode: "operation_not_approved",
              diagnosticCode: "broker_operation_not_approved",
            });

            const bookRes = await backend({
              id: "m3",
              op: "backend.invoke",
              dataset: "bookings",
              operation: "bookSeat",
              idempotencyKey: "m-k3",
              input: { name: "Ada", seats: 2 },
            });
            expect(bookRes.status).toBe(200);

            const noteRes = await backend({
              id: "m4",
              op: "backend.invoke",
              dataset: "notes",
              operation: "addNote",
              idempotencyKey: "m-k4",
              input: { body: "Bring laptop" },
            });
            expect(noteRes.status).toBe(200);

            const listBookingsRes = await backend({
              id: "m5",
              op: "backend.invoke",
              dataset: "bookings",
              operation: "listBookings",
              idempotencyKey: "m-k5",
              input: {},
            });
            expect(await listBookingsRes.json()).toMatchObject({
              result: { rows: [{ name: "Ada", seats: 2 }] },
            });

            const listNotesRes = await backend({
              id: "m6",
              op: "backend.invoke",
              dataset: "notes",
              operation: "listNotes",
              idempotencyKey: "m-k6",
              input: {},
            });
            expect(await listNotesRes.json()).toMatchObject({
              result: { rows: [{ body: "Bring laptop" }] },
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

  it("verifies a workspace app's served bundle as one member, and stops when members cannot open it", async () => {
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
          operationIds: [BOOK_OP_ID, LIST_OP_ID],
        },
      }),
      "apps/booking/index.html": '<!doctype html><script type="module" src="./app.js"></script>',
      "apps/booking/app.js": "console.log('ready');",
    };
    const approvedArtifacts = async () => ({
      revision: WORKSHOP_REVISION,
      schemaSql: WORKSHOP_SCHEMA,
      operationSource: WORKSHOP_BACKEND,
      active: true,
    });
    const served = await prepareLocalAppPublication(
      { workspaceId: "ws-1", appRoot: "apps/booking", versionId: "main" },
      {
        deferredWrites: [],
        adapter: makeMemoryAdapter(files),
        signal: controller.signal,
        assertCurrent: () => {},
        compile: (req) => compileClosedApp(req),
        resolveDatasetRevision: async () => WORKSHOP_REVISION,
      },
    );
    const publicationId = sha("workspace-booking");
    const readiness = (
      collectionState: "ready" | "unbound",
      members: AppReadiness["members"],
    ): AppReadiness => ({
      kind: "readiness",
      publicationId,
      authorityRevision: 3,
      appRoot: "apps/booking",
      sourceRevision: served.candidate.sourceRevision,
      state: "active",
      collections: [
        { datasetId: WORKSHOP_DEF.datasetId, name: "Workshop", state: collectionState },
      ],
      members,
    });
    const ana = (opens: boolean): AppReadiness["members"][number] => ({
      memberId: "ana",
      name: "Ana",
      opens,
      ...(opens ? {} : { reason: "no-collection-access" as const }),
      collections: opens
        ? [{ datasetId: WORKSHOP_DEF.datasetId, access: "edit", operations: ["bookSeat"] }]
        : [],
    });
    const verify = (
      workspacePublication: VerifyLocalAppFrontendDeps["workspacePublication"],
      memberId: string | undefined,
      runBrowser: VerifyLocalAppFrontendDeps["runBrowser"] = vi.fn(),
    ) =>
      verifyLocalAppFrontend(
        {
          action: "verifyFrontend",
          workspaceId: "ws-1",
          publicationId,
          versionId: "main",
          ...(memberId ? { memberId } : {}),
        },
        {
          workspaceId: "ws-1",
          workspaceRoot: "C:\\workspace",
          signal: controller.signal,
          assertCurrent: () => {},
          flushCapture: async () => ({ deferredWrites: [] }),
          withAdapter: vi.fn(),
          compile: vi.fn(),
          compileDataset: (src, path) => compileDatasetOperations(src, path),
          datasetRuntime: {},
          approvedArtifacts,
          hasLocalPublication: async () => false,
          workspacePublication,
          verificationPublication: vi.fn(),
          runBrowser,
        },
      );

    const unbound = await verify(async () => ({ readiness: readiness("unbound", []) }), undefined);
    expect(unbound).toMatchObject({
      ok: false,
      stage: "compile",
      target: { kind: "publication", publicationId, audience: "workspace" },
      diagnostics: [{ code: "publication_not_ready", detail: 'Collection "Workshop" is unbound.' }],
    });

    const shut = await verify(async () => ({ readiness: readiness("ready", [ana(false)]) }), "ana");
    expect(shut).toMatchObject({
      ok: false,
      target: { memberId: "ana" },
      diagnostics: [{ code: "member_cannot_open", detail: "Reason: no-collection-access." }],
    });
    const unknown = await verify(async () => ({ readiness: readiness("ready", []) }), "bo");
    expect(unknown.diagnostics).toMatchObject([
      { code: "member_cannot_open", detail: "No current member has this memberId." },
    ]);

    const asAna = await verify(
      async (_id, memberId) => {
        expect(memberId).toBe("ana");
        return {
          readiness: readiness("ready", [ana(true)]),
          served: { authorityRevision: 3, candidate: served.candidate, files: served.files },
        };
      },
      "ana",
      async (browserInput: AppFrontendBrowserVerifyInput) => {
        const started = await browserInput.startSession();
        try {
          const { backend } = await exchangeLaunchProof(started.url);
          const booked = await backend({
            id: "r1",
            op: "backend.invoke",
            operation: "bookSeat",
            idempotencyKey: "k1",
            input: { name: "Ana", seats: 1 },
          });
          expect(booked.status).toBe(200);
          const listed = await backend({
            id: "r2",
            op: "backend.invoke",
            operation: "listBookings",
            idempotencyKey: "k2",
            input: {},
          });
          expect(listed.status).toBe(404);
          expect(browserInput.consumeBackendHint("backend.invoke", "listBookings")).toMatchObject({
            reasonCode: "operation_not_approved",
          });
        } finally {
          await started.stop();
        }
        return {
          ok: true,
          stage: "complete",
          startupOk: true,
          stepsOk: true,
          handshake: { delivered: true, messageCount: 1 },
          brokerCalls: [],
          steps: [],
          diagnostics: [],
          externalRequestsBlocked: 0,
        };
      },
    );
    expect(asAna).toMatchObject({
      ok: true,
      target: { kind: "publication", authorityRevision: 3, audience: "workspace", memberId: "ana" },
    });
  });

  it("supports in-memory document Collection dry-run and unconnected refusal", async () => {
    const controller = new AbortController();
    const collectionYaml = "version: 1\nname: Signups\nfields:\n  Name:\n    type: text\n";
    const files: Record<string, string> = {
      "signups/collection.yaml": collectionYaml,
      "apps/form/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
        collection: {
          kind: "collection-create",
          collectionPath: "../../signups",
          allowedFields: ["Name"],
          requiredFields: ["Name"],
          readFields: ["Name"],
        },
      }),
      "apps/form/index.html": "<!doctype html><h1>Form</h1>",
      "apps/static/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
      }),
      "apps/static/index.html": "<!doctype html><h1>Static</h1>",
    };

    const versions: string[] = [];
    const collectionResult = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/form", versionId: "main" },
      {
        workspaceId: "ws-1",
        workspaceRoot: "C:\\workspace",
        signal: controller.signal,
        assertCurrent: () => {},
        flushCapture: async () => ({ deferredWrites: [] }),
        withAdapter: async (work) => work(makeMemoryAdapter(files, versions)),
        compile: (req) => compileClosedApp(req),
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        datasetRuntime: {},
        approvedArtifacts: vi.fn(),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput) => {
          const started = await browserInput.startSession();
          try {
            const { backend } = await exchangeLaunchProof(started.url);
            const created = await backend({
              id: "c1",
              op: "collection.create",
              idempotencyKey: "k1",
              fields: { Name: "Ada" },
            });
            expect(created.status).toBe(200);
            const listed = await backend({ id: "l1", op: "collection.list", limit: 10 });
            expect(listed.status).toBe(200);
            expect(await listed.json()).toMatchObject({
              records: [{ fields: { Name: "Ada" } }],
              nextPath: null,
            });
          } finally {
            await started.stop();
          }
          return {
            ok: true,
            stage: "complete",
            startupOk: true,
            stepsOk: true,
            handshake: { delivered: true, messageCount: 2 },
            brokerCalls: [],
            steps: [],
            diagnostics: [],
            externalRequestsBlocked: 0,
          };
        },
      },
    );
    expect(collectionResult.ok).toBe(true);
    expect(new Set(versions)).toEqual(new Set(["main"]));
    expect(collectionResult.diagnostics).toEqual([
      expect.objectContaining({
        code: "input_outside_app_root",
        severity: "warning",
        path: "signups/collection.yaml",
      }),
    ]);

    const featureVersions: string[] = [];
    const featureResult = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/form", versionId: "feature" },
      {
        workspaceId: "ws-1",
        workspaceRoot: "C:\\workspace",
        signal: controller.signal,
        assertCurrent: () => {},
        flushCapture: async () => ({ deferredWrites: [] }),
        withAdapter: async (work) => work(makeMemoryAdapter(files, featureVersions)),
        compile: (req) => compileClosedApp(req),
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        datasetRuntime: {},
        approvedArtifacts: vi.fn(),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput) => {
          const started = await browserInput.startSession();
          try {
            const { backend } = await exchangeLaunchProof(started.url);
            const created = await backend({
              id: "c1",
              op: "collection.create",
              idempotencyKey: "k1",
              fields: { Name: "Ada" },
            });
            expect(created.status).toBe(404);
            expect(browserInput.consumeBackendHint("collection.create")).toMatchObject({
              reasonCode: "operation_not_approved",
              detail:
                "Previews of non-Main versions are read-only. Merge into Main to save changes to this Collection.",
            });
            const listed = await backend({ id: "l1", op: "collection.list", limit: 10 });
            expect(listed.status).toBe(200);
            expect(await listed.json()).toMatchObject({
              records: [],
              nextPath: null,
            });
          } finally {
            await started.stop();
          }
          return {
            ok: true,
            stage: "complete",
            startupOk: true,
            stepsOk: true,
            handshake: { delivered: true, messageCount: 2 },
            brokerCalls: [],
            steps: [],
            diagnostics: [],
            externalRequestsBlocked: 0,
          };
        },
      },
    );
    expect(featureResult.ok).toBe(true);
    expect(new Set(featureVersions)).toEqual(new Set(["feature"]));

    const unconnectedResult = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/static", versionId: "main" },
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
        approvedArtifacts: vi.fn(),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput) => {
          const started = await browserInput.startSession();
          try {
            const { backend } = await exchangeLaunchProof(started.url);
            const denied = await backend({ id: "u1", op: "collection.list", limit: 10 });
            expect(denied.status).toBe(404);
            expect(browserInput.consumeBackendHint("collection.list", undefined)).toMatchObject({
              reasonCode: "unconnected",
              diagnosticCode: "broker_unconnected",
            });
          } finally {
            await started.stop();
          }
          return {
            ok: false,
            stage: "runtime",
            startupOk: false,
            stepsOk: true,
            handshake: { delivered: true, messageCount: 1 },
            brokerCalls: [],
            steps: [],
            diagnostics: [],
            externalRequestsBlocked: 0,
          };
        },
      },
    );
    expect(unconnectedResult.ok).toBe(false);
  });

  it("enforces dataset createFields restrictions and monotonic UUIDv7 request IDs in dry-run", async () => {
    const controller = new AbortController();
    const idField = uuid("b9100000", 3);
    const nameField = uuid("b9100000", 4);
    const notesField = uuid("b9100000", 5);
    const createOpId = uuid("b9100000", 6);
    const listOpId = uuid("b9100000", 7);
    const formDef: DatasetDefinition = {
      formatVersion: 1,
      datasetId: uuid("b9100000", 1),
      name: "Signups",
      schemaPath: "signups/schema.sql",
      operationsPath: "signups/backend.ts",
      tables: [
        {
          tableId: uuid("b9100000", 2),
          name: "Guests",
          sqlName: "guests",
          primaryKey: "id",
          fields: [
            {
              fieldId: idField,
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
            },
            {
              fieldId: nameField,
              name: "Name",
              sqlColumn: "name",
              type: "text",
              required: true,
              unique: false,
            },
            {
              fieldId: notesField,
              name: "Notes",
              sqlColumn: "notes",
              type: "text",
              required: false,
              unique: false,
            },
          ],
        },
      ],
      operations: [
        {
          operationId: createOpId,
          name: "createGuest",
          label: "Create guest",
          tableId: uuid("b9100000", 2),
          kind: "create",
          access: "link",
          readOnly: false,
          fieldIds: [nameField, notesField],
        },
        {
          operationId: listOpId,
          name: "listGuests",
          label: "List guests",
          tableId: uuid("b9100000", 2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [idField, nameField, notesField],
        },
      ],
    };
    const formSchema = `CREATE TABLE "guests" ("id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL, "notes" TEXT);`;
    const formBackend = `globalThis.operations = {
      createGuest(ctx, input) {
        const values = input?.values ?? {};
        const name = String(values[${JSON.stringify(nameField)}] ?? "");
        const notes = values[${JSON.stringify(notesField)}] ?? null;
        ctx.db.execute("INSERT INTO guests(id, name, notes) VALUES(?, ?, ?)", [ctx.requestId, name, notes]);
        return { id: ctx.requestId };
      },
      listGuests(ctx) {
        return { rows: ctx.db.query("SELECT id, name, notes FROM guests ORDER BY id") };
      },
    };`;
    const formRev: DatasetRevision = (() => {
      const draft: DatasetRevision = {
        datasetId: formDef.datasetId,
        revision: 1,
        revisionSha256: "0".repeat(64),
        definitionSha256: sha(datasetDefinitionDigestContent(formDef)),
        schemaSha256: sha(formSchema),
        operationsSha256: sha(formBackend),
        definition: formDef,
      };
      draft.revisionSha256 = sha(datasetRevisionDigestContent(draft));
      return draft;
    })();
    const files: Record<string, string> = {
      "signups/dataset.json": JSON.stringify(formDef),
      "apps/signup/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          datasetPath: "signups/dataset.json",
          revision: 1,
          revisionSha256: formRev.revisionSha256,
          operationIds: [createOpId, listOpId],
          createFields: [{ operationId: createOpId, fieldIds: [nameField] }],
        },
      }),
      "apps/signup/index.html": "<!doctype html><h1>Signup</h1>",
    };

    const result = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/signup", versionId: "main" },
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
          revision: formRev,
          schemaSql: formSchema,
          operationSource: formBackend,
          active: true,
        }),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput) => {
          const started = await browserInput.startSession();
          try {
            const { backend } = await exchangeLaunchProof(started.url);

            const unapprovedField = await backend({
              id: "f-bad-1",
              op: "backend.invoke",
              operation: "createGuest",
              idempotencyKey: "bad-field",
              input: { values: { [nameField]: "Ada", [notesField]: "VIP" } },
            });
            expect(unapprovedField.status).toBe(404);
            expect(browserInput.consumeBackendHint("backend.invoke", "createGuest")).toMatchObject({
              reasonCode: "operation_not_approved",
              diagnosticCode: "broker_operation_not_approved",
            });

            const badShape = await backend({
              id: "f-bad-2",
              op: "backend.invoke",
              operation: "createGuest",
              idempotencyKey: "bad-shape",
              input: { [nameField]: "Ada" },
            });
            expect(badShape.status).toBe(404);
            expect(browserInput.consumeBackendHint("backend.invoke", "createGuest")).toMatchObject({
              reasonCode: "operation_not_approved",
              diagnosticCode: "broker_operation_not_approved",
            });

            const expectedNames: string[] = [];
            for (let i = 1; i <= 12; i++) {
              const name = `guest-${i}`;
              expectedNames.push(name);
              const res = await backend({
                id: `c-${i}`,
                op: "backend.invoke",
                operation: "createGuest",
                idempotencyKey: `k-${i}`,
                input: { values: { [nameField]: name } },
              });
              expect(res.status).toBe(200);
            }
            const listed = await backend({
              id: "l-all",
              op: "backend.invoke",
              operation: "listGuests",
              idempotencyKey: "k-list",
              input: {},
            });
            expect(listed.status).toBe(200);
            const body = (await listed.json()) as {
              result: { rows: Array<{ id: string; name: string }> };
            };
            expect(body.result.rows.map((row) => row.name)).toEqual(expectedNames);
            for (const row of body.result.rows) {
              expect(row.id).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
              );
            }
          } finally {
            await started.stop();
          }
          return {
            ok: true,
            stage: "complete",
            startupOk: true,
            stepsOk: true,
            handshake: { delivered: true, messageCount: 15 },
            brokerCalls: [],
            steps: [],
            diagnostics: [],
            externalRequestsBlocked: 0,
          };
        },
      },
    );
    expect(result.ok).toBe(true);
  });

  it("refuses reversible dataset actions that omit or oversize undo without committing", async () => {
    const controller = new AbortController();
    const idField = uuid("b9200000", 3);
    const nameField = uuid("b9200000", 4);
    const addOpId = uuid("b9200000", 6);
    const undoOpId = uuid("b9200000", 7);
    const listOpId = uuid("b9200000", 8);
    const revDef: DatasetDefinition = {
      formatVersion: 1,
      datasetId: uuid("b9200000", 1),
      name: "Tasks",
      schemaPath: "tasks/schema.sql",
      operationsPath: "tasks/backend.ts",
      tables: [
        {
          tableId: uuid("b9200000", 2),
          name: "Tasks",
          sqlName: "tasks",
          primaryKey: "id",
          fields: [
            {
              fieldId: idField,
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
            },
            {
              fieldId: nameField,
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
          operationId: addOpId,
          name: "addTask",
          label: "Add task",
          tableId: uuid("b9200000", 2),
          kind: "action",
          access: "link",
          readOnly: false,
          fieldIds: [],
          reversedBy: "removeTask",
        },
        {
          operationId: undoOpId,
          name: "removeTask",
          label: "Remove task",
          tableId: uuid("b9200000", 2),
          kind: "action",
          access: "owner",
          readOnly: false,
          fieldIds: [],
        },
        {
          operationId: listOpId,
          name: "listTasks",
          label: "List tasks",
          tableId: uuid("b9200000", 2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [idField, nameField],
        },
      ],
    };
    const revSchema = `CREATE TABLE "tasks" ("id" TEXT PRIMARY KEY NOT NULL, "name" TEXT NOT NULL);`;
    const revBackend = `globalThis.operations = {
      addTask(ctx, input) {
        ctx.db.execute("INSERT INTO tasks(id, name) VALUES(?, ?)", [ctx.requestId, String(input?.name ?? "")]);
        if (input?.mode === "missing") return { id: ctx.requestId };
        if (input?.mode === "oversize") return { id: ctx.requestId, undo: { blob: "x".repeat(20_000) } };
        return { id: ctx.requestId, undo: { id: ctx.requestId } };
      },
      removeTask(ctx, input) {
        ctx.db.execute("DELETE FROM tasks WHERE id = ?", [String(input?.id ?? "")]);
        return { removed: true };
      },
      listTasks(ctx) {
        return { rows: ctx.db.query("SELECT id, name FROM tasks ORDER BY id") };
      },
    };`;
    const revRevision: DatasetRevision = (() => {
      const draft: DatasetRevision = {
        datasetId: revDef.datasetId,
        revision: 1,
        revisionSha256: "0".repeat(64),
        definitionSha256: sha(datasetDefinitionDigestContent(revDef)),
        schemaSha256: sha(revSchema),
        operationsSha256: sha(revBackend),
        definition: revDef,
      };
      draft.revisionSha256 = sha(datasetRevisionDigestContent(draft));
      return draft;
    })();
    const files: Record<string, string> = {
      "tasks/dataset.json": JSON.stringify(revDef),
      "apps/tasks/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          datasetPath: "tasks/dataset.json",
          revision: 1,
          revisionSha256: revRevision.revisionSha256,
          operationIds: [addOpId, listOpId],
        },
      }),
      "apps/tasks/index.html": "<!doctype html><h1>Tasks</h1>",
    };

    const result = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/tasks", versionId: "main" },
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
          revision: revRevision,
          schemaSql: revSchema,
          operationSource: revBackend,
          active: true,
        }),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: async (browserInput) => {
          const started = await browserInput.startSession();
          try {
            const { backend } = await exchangeLaunchProof(started.url);

            const missing = await backend({
              id: "u1",
              op: "backend.invoke",
              operation: "addTask",
              idempotencyKey: "k-missing",
              input: { name: "bad-1", mode: "missing" },
            });
            expect(missing.status).toBe(200);
            expect(missing.headers.get("x-dohc-app-refusal")).toBe("1");
            expect(await missing.json()).toMatchObject({ code: "undo_missing" });

            const oversize = await backend({
              id: "u2",
              op: "backend.invoke",
              operation: "addTask",
              idempotencyKey: "k-oversize",
              input: { name: "bad-2", mode: "oversize" },
            });
            expect(oversize.status).toBe(200);
            expect(oversize.headers.get("x-dohc-app-refusal")).toBe("1");
            expect(await oversize.json()).toMatchObject({ code: "undo_missing" });

            const emptyList = await backend({
              id: "u3",
              op: "backend.invoke",
              operation: "listTasks",
              idempotencyKey: "k-list-1",
              input: {},
            });
            expect(emptyList.status).toBe(200);
            expect(await emptyList.json()).toMatchObject({ result: { rows: [] } });

            const okAdd = await backend({
              id: "u4",
              op: "backend.invoke",
              operation: "addTask",
              idempotencyKey: "k-ok",
              input: { name: "good-1", mode: "ok" },
            });
            expect(okAdd.status).toBe(200);

            const afterList = await backend({
              id: "u5",
              op: "backend.invoke",
              operation: "listTasks",
              idempotencyKey: "k-list-2",
              input: {},
            });
            expect(afterList.status).toBe(200);
            expect(await afterList.json()).toMatchObject({
              result: { rows: [{ name: "good-1" }] },
            });
          } finally {
            await started.stop();
          }
          return {
            ok: true,
            stage: "complete",
            startupOk: true,
            stepsOk: true,
            handshake: { delivered: true, messageCount: 5 },
            brokerCalls: [],
            steps: [],
            diagnostics: [],
            externalRequestsBlocked: 0,
          };
        },
      },
    );
    expect(result.ok).toBe(true);
  });

  it("warns when entryPath or inputs escape appRoot without failing local verification", async () => {
    const controller = new AbortController();
    const files: Record<string, string> = {
      "tournament/spectator/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "../spectator.tsx",
        inputs: ["../spectator.tsx", "../shared/theme.css", "local.ts"],
        packageMap: {},
      }),
      "tournament/spectator.tsx":
        "import './shared/theme.css'; import { label } from './spectator/local.ts'; document.body.textContent = label;",
      "tournament/shared/theme.css": "body { margin: 0; }",
      "tournament/spectator/local.ts": "export const label = 'spectator';",
    };
    const okBrowser = async () => ({
      ok: true,
      stage: "complete" as const,
      startupOk: true,
      stepsOk: true,
      handshake: { delivered: true, messageCount: 0 },
      brokerCalls: [],
      steps: [],
      diagnostics: [],
      externalRequestsBlocked: 0,
    });

    const candidateResult = await verifyLocalAppFrontend(
      {
        action: "verifyFrontend",
        workspaceId: "ws-1",
        appRoot: "tournament/spectator",
        versionId: "main",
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
        approvedArtifacts: vi.fn(),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: okBrowser,
      },
    );

    expect(candidateResult.ok).toBe(true);
    expect(candidateResult.stage).toBe("complete");
    expect(candidateResult.diagnostics).toEqual([
      expect.objectContaining({
        code: "input_outside_app_root",
        severity: "warning",
        path: "tournament/spectator.tsx",
      }),
      expect.objectContaining({
        code: "input_outside_app_root",
        severity: "warning",
        path: "tournament/shared/theme.css",
      }),
    ]);
    for (const diagnostic of candidateResult.diagnostics) {
      expect(diagnostic.detail).toMatch(/default share link/i);
      expect(diagnostic.remedy).toMatch(/app folder|share link/i);
    }

    const siblingFiles: Record<string, string> = {
      "apps/demo/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "main.ts",
        inputs: ["main.ts", "../demo-shared/lib.ts"],
        packageMap: {},
      }),
      "apps/demo/main.ts": "import { x } from '../demo-shared/lib.ts'; console.log(x);",
      "apps/demo-shared/lib.ts": "export const x = 1;",
    };
    const siblingResult = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "apps/demo", versionId: "main" },
      {
        workspaceId: "ws-1",
        workspaceRoot: "C:\\workspace",
        signal: controller.signal,
        assertCurrent: () => {},
        flushCapture: async () => ({ deferredWrites: [] }),
        withAdapter: async (work) => work(makeMemoryAdapter(siblingFiles)),
        compile: (req) => compileClosedApp(req),
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        datasetRuntime: {},
        approvedArtifacts: vi.fn(),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: vi.fn(),
        runBrowser: okBrowser,
      },
    );
    expect(siblingResult.ok).toBe(true);
    expect(siblingResult.diagnostics).toEqual([
      expect.objectContaining({
        code: "input_outside_app_root",
        severity: "warning",
        path: "apps/demo-shared/lib.ts",
      }),
    ]);

    const pubId = sha("pub-outside");
    const pubResult = await verifyLocalAppFrontend(
      { action: "verifyFrontend", workspaceId: "ws-1", publicationId: pubId, versionId: "main" },
      {
        workspaceId: "ws-1",
        workspaceRoot: "C:\\workspace",
        signal: controller.signal,
        assertCurrent: () => {},
        flushCapture: async () => ({ deferredWrites: [] }),
        withAdapter: vi.fn(),
        compile: vi.fn(),
        compileDataset: vi.fn(),
        datasetRuntime: {},
        approvedArtifacts: vi.fn(),
        hasLocalPublication: async () => true,
        workspacePublication: vi.fn(),
        verificationPublication: async () => ({
          publicationId: pubId,
          authorityRevision: 1,
          appRoot: "tournament/spectator",
          kind: "unconnected",
          resourceId: "res-1",
          candidate: {
            versionId: "main",
            appRoot: "tournament/spectator",
            entryPath: "tournament/spectator.tsx",
            packageMap: {},
            sourceRevision: sha("src"),
            sourceDigest: sha("src-d"),
            dependencyLockDigest: sha("dep-d"),
            bundleDigest: sha("bun-d"),
            buildDigest: sha("bld-d"),
            compilerIdentity: {
              recipe: "dohc-closed-app-v5",
              version: "0.28.1",
              binarySha256: sha("bin"),
            },
            inputs: [
              { path: "tournament/spectator/app.publish.json", sha256: sha("m"), byteLength: 10 },
              { path: "tournament/spectator.tsx", sha256: sha("e"), byteLength: 10 },
            ],
            dependencies: ["tournament/spectator.tsx"],
            files: [
              {
                path: "bundle.js",
                sha256: sha("b"),
                byteLength: 10,
                contentType: "application/javascript; charset=utf-8",
              },
            ],
            capabilities: [],
          },
          files: [
            {
              path: "bundle.js",
              sha256: sha("b"),
              byteLength: 10,
              contentType: "application/javascript; charset=utf-8",
              bytes: new TextEncoder().encode("console.log(1);"),
            },
          ],
        }),
        runBrowser: okBrowser,
      },
    );
    expect(pubResult.ok).toBe(true);
    expect(pubResult.diagnostics).toEqual([
      expect.objectContaining({
        code: "input_outside_app_root",
        severity: "warning",
        path: "tournament/spectator.tsx",
      }),
    ]);
  });

  it("verifies an app read from elsewhere against workspace Collection rules, as a member, and reports unavailable rules", async () => {
    const workspaceFiles = { "workshop/dataset.json": JSON.stringify(WORKSHOP_DEF) };
    const appFiles = {
      "booking/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          datasetPath: "workshop/dataset.json",
          operationIds: [BOOK_OP_ID],
        },
      }),
      "booking/index.html": "<!doctype html><p>book</p>",
    };
    const approvedArtifacts = vi.fn(async () => ({
      revision: WORKSHOP_REVISION,
      schemaSql: WORKSHOP_SCHEMA,
      operationSource: WORKSHOP_BACKEND,
      active: true,
    }));
    const datasetCaller = vi.fn(() => ({ access: "edit" as const, helper: true }));
    let booked: unknown;
    const verify = () =>
      verifyLocalAppFrontend(
        { action: "verifyFrontend", workspaceId: "ws-1", appRoot: "booking", versionId: "main" },
        {
          workspaceId: "ws-1",
          workspaceRoot: ["D:/Team Drive/ws", "C:/personal"],
          signal: new AbortController().signal,
          assertCurrent: () => {},
          flushCapture: async () => ({ deferredWrites: [] }),
          withAdapter: async (work) => work(makeMemoryAdapter(workspaceFiles)),
          appSource: () => makeMemoryAdapter(appFiles),
          resolveDatasetCapability: async (_reference, datasetId) =>
            parseAppDatasetCapability({
              kind: "dataset",
              datasetId,
              revision: 1,
              revisionSha256: WORKSHOP_REVISION.revisionSha256,
              operationIds: [BOOK_OP_ID],
              operations: [
                { operationId: BOOK_OP_ID, name: "bookSeat", access: "link", readOnly: false },
              ],
              name: "Workshop",
            }),
          datasetCaller,
          compile: (req) => compileClosedApp(req),
          compileDataset: (src, path) => compileDatasetOperations(src, path),
          datasetRuntime: {},
          approvedArtifacts,
          hasLocalPublication: vi.fn(),
          workspacePublication: vi.fn(),
          verificationPublication: vi.fn(),
          runBrowser: async (browserInput: AppFrontendBrowserVerifyInput) => {
            const started = await browserInput.startSession();
            try {
              const { backend } = await exchangeLaunchProof(started.url);
              booked = await (
                await backend({
                  id: "r1",
                  op: "backend.invoke",
                  operation: "bookSeat",
                  idempotencyKey: "k1",
                  input: { name: "Ada", seats: 1 },
                })
              ).json();
            } finally {
              await started.stop();
            }
            return {
              ok: true,
              stage: "complete",
              startupOk: true,
              stepsOk: true,
              handshake: { delivered: true, messageCount: 1 },
              brokerCalls: [],
              steps: [],
              diagnostics: [],
              externalRequestsBlocked: 0,
            };
          },
        },
      );
    expect(await verify()).toMatchObject({ ok: true, target: { appRoot: "booking" } });
    expect(booked).toMatchObject({ result: { seats: 1 } });
    expect(datasetCaller).toHaveBeenCalledWith(WORKSHOP_DEF.datasetId);
    approvedArtifacts.mockRejectedValueOnce(
      new CollectionRulesUnavailableError(
        "D:/Team Drive/ws/workshop/schema.sql is hidden, see C:/personal/booking.",
      ),
    );
    expect(await verify()).toMatchObject({
      ok: false,
      stage: "compile",
      diagnostics: [
        {
          code: "collection_rules_unavailable",
          detail: "<workspace>/workshop/schema.sql is hidden, see <workspace>/booking.",
        },
      ],
    });
  });

  it("matches overlapping backend expectations using complete one-to-one bipartite matching", () => {
    const calls = [
      { op: "backend.invoke" as const, operation: "load", status: 200, ok: true },
      { op: "backend.invoke" as const, operation: "save", status: 200, ok: true },
    ];
    expect(unmatchedExpectations(calls, [{ op: "backend.invoke" }, { operation: "load" }])).toEqual(
      [],
    );
    expect(
      unmatchedExpectations(calls, [{ operation: "load" }, { operation: "load" }]),
    ).toHaveLength(1);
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

  it("refuses a Collection that is not active or a Collection schema that changed", async () => {
    const controller = new AbortController();
    const { candidate } = await prepare(controller.signal);
    const deps = {
      workspaceId: "ws-1",
      signal: controller.signal,
      assertCurrent: () => {},
      withAdapter: async <T>(work: (adapter: VersionedLiveAdapter) => Promise<T>) =>
        work(makeMemoryAdapter({ ...files, "collections/notes/collection.yaml": "name: Notes\n" })),
    };
    await expect(
      resolveDryRunData(candidate, {
        ...deps,
        approvedArtifacts: async () => ({ ...approved, active: false }),
      }),
    ).rejects.toThrow("This Collection is unavailable on this device.");

    const creating = {
      ...candidate,
      capabilities: [
        {
          kind: "collection-create" as const,
          collectionPath: "collections/notes",
          schemaSha256: sha("name: Other\n"),
        },
      ],
    } as unknown as typeof candidate;
    await expect(
      resolveDryRunData(creating, { ...deps, approvedArtifacts: async () => approved }),
    ).rejects.toThrow("The Collection schema changed. Prepare the app again.");
    await expect(
      resolveDryRunData(
        {
          ...creating,
          capabilities: [{ ...creating.capabilities[0]!, schemaSha256: sha("name: Notes\n") }],
        } as typeof creating,
        { ...deps, approvedArtifacts: async () => approved },
      ),
    ).resolves.toMatchObject({ collectionSchemaText: "name: Notes\n" });
  });

  it("keeps why a backend call failed only for a verification that reads it back", async () => {
    const controller = new AbortController();
    const { candidate, files: built } = await prepare(controller.signal);
    const resolvedDatasets = new Map([[WORKSHOP_REVISION.datasetId, approved]]);
    for (const collectHints of [false, true]) {
      const dryRun = await createDryRunAppHost({
        candidate,
        files: built,
        resolvedDatasets,
        datasetRuntime: {},
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        signal: controller.signal,
        assertCurrent: () => {},
        collectHints,
      });
      try {
        const url = await dryRun.host.launch(dryRun.publicationId, controller.signal);
        const { backend } = await exchangeLaunchProof(url, false);
        await backend({
          id: "r1",
          op: "backend.invoke",
          operation: "cancelBooking",
          idempotencyKey: "k1",
          input: {},
        });
        expect(dryRun.consumeBackendHint("backend.invoke", "cancelBooking") !== undefined).toBe(
          collectHints,
        );
      } finally {
        await dryRun.close();
      }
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

  it("wakes /events subscribers when a dry-run dataset mutation commits", async () => {
    const controller = new AbortController();
    const { candidate, files: built } = await prepare(controller.signal);
    const dryRun = await createDryRunAppHost({
      candidate,
      files: built,
      resolvedDatasets: new Map([[WORKSHOP_REVISION.datasetId, approved]]),
      datasetRuntime: {},
      compileDataset: (src, path) => compileDatasetOperations(src, path),
      signal: controller.signal,
      assertCurrent: () => {},
      collectHints: false,
    });
    try {
      const url = await dryRun.host.launch(dryRun.publicationId, controller.signal);
      const { origin, proof, backend } = await exchangeLaunchProof(url, false);
      const eventsPromise = fetch(`${origin}/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "x-dohc-app-proof": proof,
        },
        body: JSON.stringify({ since: {}, holdMs: 5_000 }),
      });
      const writeRes = await backend({
        id: "w1",
        op: "backend.invoke",
        operation: "bookSeat",
        idempotencyKey: "k-live-events",
        input: { name: "Ada", seats: 2 },
      });
      expect(writeRes.status).toBe(200);
      const eventsRes = await eventsPromise;
      expect(eventsRes.status).toBe(200);
      await expect(eventsRes.json()).resolves.toEqual({
        changed: [{ dataset: "", revision: 1 }],
      });
    } finally {
      await dryRun.close();
    }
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
  const list = async (dryRun: Awaited<ReturnType<typeof createDryRunAppHost>>, name: string) => {
    const url = await dryRun.host.launch(dryRun.publicationId, new AbortController().signal);
    const { backend } = await exchangeLaunchProof(url, false);
    const response = await backend({
      id: "l1",
      op: "backend.invoke",
      operation: name,
      idempotencyKey: "l1",
      input: {},
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { result: { rows: unknown[] } }).result.rows;
  };

  it("seeds a read-only app's temporary Collection through the Collection's own actions", async () => {
    const controller = new AbortController();
    const { candidate, files: built } = await prepare(controller.signal);
    const open = (seed?: Parameters<typeof createDryRunAppHost>[0]["seed"]) =>
      createDryRunAppHost({
        candidate: readOnly(candidate),
        files: built,
        resolvedDatasets: new Map([[WORKSHOP_REVISION.datasetId, approved]]),
        datasetRuntime: {},
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        signal: controller.signal,
        assertCurrent: () => {},
        ...(seed ? { seed } : {}),
      });
    const seeded = await open([
      { kind: "invoke", operation: "bookSeat", input: { name: "Ada", seats: 2 } },
      { kind: "invoke", operation: "bookSeat", input: { name: "Grace", seats: 3 } },
    ]);
    try {
      expect(await list(seeded, "listBookings")).toEqual([
        expect.objectContaining({ name: "Ada", seats: 2 }),
        expect.objectContaining({ name: "Grace", seats: 3 }),
      ]);
    } finally {
      await seeded.close();
    }
    const empty = await open();
    try {
      expect(await list(empty, "listBookings")).toEqual([]);
    } finally {
      await empty.close();
    }

    // Any JSON input reaches the action as written, including null; only a missing one becomes {}.
    const echo = {
      ...approved,
      operationSource: WORKSHOP_BACKEND.replace(
        'String(input?.name ?? "")',
        "JSON.stringify(input)",
      ),
    };
    const inputs = await createDryRunAppHost({
      candidate: readOnly(candidate),
      files: built,
      resolvedDatasets: new Map([[WORKSHOP_REVISION.datasetId, echo]]),
      datasetRuntime: {},
      compileDataset: (src, path) => compileDatasetOperations(src, path),
      signal: controller.signal,
      assertCurrent: () => {},
      seed: [
        { kind: "invoke", operation: "bookSeat", input: "Ada" },
        { kind: "invoke", operation: "bookSeat", input: null },
        { kind: "invoke", operation: "bookSeat", input: [1, 2] },
        { kind: "invoke", operation: "bookSeat" },
      ],
    });
    try {
      expect(
        ((await list(inputs, "listBookings")) as Array<{ name: string }>).map((row) => row.name),
      ).toEqual(['"Ada"', "null", "[1,2]", "{}"]);
    } finally {
      await inputs.close();
    }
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

  it("seeds and makes up document Collection records that the app reads only through its own fields", async () => {
    const controller = new AbortController();
    const schema =
      "version: 1\nname: Signups\nfields:\n  Name:\n    type: text\n  Notes:\n    type: text\n  Size:\n    type: select\n    options: [S, M]\n";
    const docFiles: Record<string, string> = {
      "apps/form/signups/collection.yaml": schema,
      "apps/form/app.publish.json": JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html"],
        packageMap: {},
        collection: {
          kind: "collection-create",
          collectionPath: "signups",
          allowedFields: ["Name"],
          requiredFields: ["Name"],
          readFields: ["Name", "Size"],
        },
      }),
      "apps/form/index.html": "<!doctype html><h1>Form</h1>",
    };
    const { candidate, files: built } = await prepareLocalAppPublication(
      { workspaceId: "ws-1", appRoot: "apps/form", versionId: "feature" },
      {
        deferredWrites: [],
        adapter: makeMemoryAdapter(docFiles),
        signal: controller.signal,
        assertCurrent: () => {},
        compile: (req) => compileClosedApp(req),
        resolveDatasetRevision: vi.fn(),
      },
    );
    const open = (extra: Partial<Parameters<typeof createDryRunAppHost>[0]>) =>
      createDryRunAppHost({
        candidate,
        files: built,
        resolvedDatasets: new Map(),
        collectionSchemaText: schema,
        datasetRuntime: {},
        compileDataset: vi.fn(),
        signal: controller.signal,
        assertCurrent: () => {},
        ...extra,
      });
    const records = async (dryRun: Awaited<ReturnType<typeof open>>) => {
      const url = await dryRun.host.launch(dryRun.publicationId, controller.signal);
      const { backend } = await exchangeLaunchProof(url, false);
      const created = await backend({
        id: "c1",
        op: "collection.create",
        idempotencyKey: "k1",
        fields: { Name: "Bo" },
      });
      expect(created.status).toBe(404);
      const listed = await backend({ id: "l1", op: "collection.list", limit: 10 });
      return ((await listed.json()) as { records: Array<{ fields: unknown }> }).records.map(
        (record) => record.fields,
      );
    };

    const seeded = await open({
      seed: [{ kind: "record", fields: { Name: "Ada", Notes: "private", Size: "M" } }],
    });
    try {
      expect(await records(seeded)).toEqual([{ Name: "Ada", Size: "M" }]);
    } finally {
      await seeded.close();
    }
    await expect(open({ seed: [{ kind: "record", fields: { Size: "XL" } }] })).rejects.toThrow(
      "Seed step 1: Invalid collection response field.",
    );

    // A seeded record and an app's own record never share a path, whatever key the app sends.
    const onMain = await open({
      candidate: { ...candidate, versionId: "main" },
      seed: [{ kind: "record", fields: { Name: "Ada" } }],
    });
    try {
      const url = await onMain.host.launch(onMain.publicationId, controller.signal);
      const { backend } = await exchangeLaunchProof(url, false);
      const created = await backend({
        id: "c1",
        op: "collection.create",
        idempotencyKey: "seed:0",
        fields: { Name: "Bo" },
      });
      expect(created.status).toBe(200);
      const listed = await backend({ id: "l1", op: "collection.list", limit: 10 });
      const { records: both } = (await listed.json()) as {
        records: Array<{ path: string; recordId: string; fields: { Name: string } }>;
      };
      expect(both.map((record) => record.fields.Name).sort()).toEqual(["Ada", "Bo"]);
      expect(new Set(both.map((record) => record.path)).size).toBe(2);
      expect(new Set(both.map((record) => record.recordId)).size).toBe(2);
    } finally {
      await onMain.close();
    }

    // Records too large for the Collection are not added; the warning says so.
    const wide = Array.from({ length: 32 }, (_, i) => `F${i}${"x".repeat(118)}`);
    const tooWide = await open({
      candidate: {
        ...candidate,
        capabilities: [{ ...candidate.capabilities[0]!, readFields: wide }],
      } as typeof candidate,
      collectionSchemaText: `${schema}${wide.map((name) => `  ${name}:\n    type: text\n`).join("")}`,
      exampleData: true,
    });
    try {
      expect(tooWide.seedDiagnostics).toEqual([
        expect.objectContaining({
          code: "example_data_skipped",
          detail: "The made-up records do not fit this Collection.",
        }),
      ]);
      expect(await records(tooWide)).toEqual([]);
    } finally {
      await tooWide.close();
    }

    // An app that reads no fields gets no made-up records, and no warning about their size.
    const blind = await open({
      candidate: {
        ...candidate,
        capabilities: [{ ...candidate.capabilities[0]!, readFields: [] }],
      } as typeof candidate,
      exampleData: true,
    });
    try {
      expect(blind.seedDiagnostics).toEqual([]);
    } finally {
      await blind.close();
    }

    const examples = await open({ exampleData: true });
    try {
      expect(examples.seedDiagnostics).toEqual([]);
      expect(await records(examples)).toEqual(
        expect.arrayContaining([
          { Name: "Example Name 1", Size: "S" },
          { Name: "Example Name 2", Size: "M" },
          { Name: "Example Name 3", Size: "S" },
        ]),
      );
    } finally {
      await examples.close();
    }
  });

  it("makes up three rows per table through the generated add action, and says which tables it skipped", async () => {
    const controller = new AbortController();
    const f = (n: number) => uuid("c1000000", 10 + n);
    const ITEMS = uuid("c1000000", 1);
    const LINKED = uuid("c1000000", 2);
    const NOTES = uuid("c1000000", 3);
    const definition: DatasetDefinition = {
      formatVersion: 1,
      datasetId: uuid("c1000000", 0),
      name: "Inventory",
      schemaPath: "inventory/schema.sql",
      operationsPath: "inventory/backend.ts",
      tables: [
        {
          tableId: ITEMS,
          name: "Items",
          sqlName: "items",
          primaryKey: "num",
          fields: [
            {
              fieldId: f(1),
              name: "Number",
              sqlColumn: "num",
              type: "number",
              required: true,
              unique: true,
            },
            {
              fieldId: f(2),
              name: "Title",
              sqlColumn: "title",
              type: "text",
              required: true,
              unique: false,
            },
            {
              fieldId: f(3),
              name: "Done",
              sqlColumn: "done",
              type: "checkbox",
              required: false,
              unique: false,
            },
            {
              fieldId: f(4),
              name: "Due",
              sqlColumn: "due",
              type: "date",
              required: false,
              unique: false,
            },
            {
              fieldId: f(5),
              name: "Status",
              sqlColumn: "status",
              type: "select",
              required: true,
              unique: false,
              options: ["Open", "Closed"],
            },
            {
              fieldId: f(6),
              name: "Tags",
              sqlColumn: "tags",
              type: "multi-select",
              required: false,
              unique: false,
              options: ["a", "b"],
            },
            {
              fieldId: f(7),
              name: "Link",
              sqlColumn: "link",
              type: "url",
              required: false,
              unique: false,
            },
            {
              fieldId: f(8),
              name: "Photo",
              sqlColumn: "photo",
              type: "attachment",
              required: false,
              unique: false,
            },
          ],
        },
        {
          tableId: LINKED,
          name: "Linked",
          sqlName: "linked",
          primaryKey: "id",
          fields: [
            {
              fieldId: f(9),
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
              generated: "record-id",
            },
            {
              fieldId: f(10),
              name: "Item",
              sqlColumn: "item",
              type: "relation",
              required: true,
              unique: false,
              relation: {
                datasetId: uuid("c1000000", 0),
                tableId: ITEMS,
                fieldId: f(1),
                many: false,
              },
            },
          ],
        },
        {
          tableId: NOTES,
          name: "Notes",
          sqlName: "notes",
          primaryKey: "id",
          fields: [
            {
              fieldId: f(31),
              name: "ID",
              sqlColumn: "id",
              type: "text",
              required: true,
              unique: true,
              generated: "record-id",
            },
            {
              fieldId: f(32),
              name: "Body",
              sqlColumn: "body",
              type: "text",
              required: true,
              unique: false,
            },
          ],
        },
      ],
      operations: [
        {
          operationId: uuid("c1000000", 21),
          name: "addItem",
          label: "Add item",
          tableId: ITEMS,
          kind: "create",
          access: "owner",
          readOnly: false,
          fieldIds: [1, 2, 3, 4, 5, 6, 7, 8].map(f),
        },
        {
          operationId: uuid("c1000000", 22),
          name: "listItems",
          label: "Items",
          tableId: ITEMS,
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [1, 2, 3, 4, 5, 6, 7].map(f),
        },
        {
          operationId: uuid("c1000000", 23),
          name: "addLinked",
          label: "Add link",
          tableId: LINKED,
          kind: "create",
          access: "owner",
          readOnly: false,
          fieldIds: [f(10)],
        },
        {
          operationId: uuid("c1000000", 24),
          name: "addNote",
          label: "Add note",
          tableId: NOTES,
          kind: "create",
          access: "owner",
          readOnly: false,
          fieldIds: [f(32)],
        },
        {
          operationId: uuid("c1000000", 25),
          name: "listNotes",
          label: "Notes",
          tableId: NOTES,
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [f(31), f(32)],
        },
      ],
    };
    const schemaSql = generateDatasetSchema(definition);
    const operationSource = generateDatasetOperations(definition);
    const revision: DatasetRevision = {
      datasetId: definition.datasetId,
      revision: 1,
      revisionSha256: "0".repeat(64),
      definitionSha256: sha(datasetDefinitionDigestContent(definition)),
      schemaSha256: sha(schemaSql),
      operationsSha256: sha(operationSource),
      definition,
    };
    revision.revisionSha256 = sha(datasetRevisionDigestContent(revision));
    const { candidate, files: built } = await prepare(controller.signal);
    const inventory = {
      ...candidate,
      capabilities: [
        {
          kind: "dataset" as const,
          datasetId: definition.datasetId,
          revision: 1,
          revisionSha256: revision.revisionSha256,
          operationIds: [uuid("c1000000", 22), uuid("c1000000", 25)],
          name: "Inventory",
          operations: [
            {
              operationId: uuid("c1000000", 22),
              name: "listItems",
              access: "owner" as const,
              readOnly: true,
            },
            {
              operationId: uuid("c1000000", 25),
              name: "listNotes",
              access: "owner" as const,
              readOnly: true,
            },
          ],
        },
      ],
    };
    const open = (
      target: typeof candidate,
      dataset: typeof approved,
      member?: AppReadiness["members"][number],
      seed?: Parameters<typeof createDryRunAppHost>[0]["seed"],
    ) =>
      createDryRunAppHost({
        candidate: target,
        files: built,
        resolvedDatasets: new Map([[dataset.revision.datasetId, dataset]]),
        datasetRuntime: {},
        compileDataset: (src, path) => compileDatasetOperations(src, path),
        signal: controller.signal,
        assertCurrent: () => {},
        exampleData: true,
        ...(member ? { member } : {}),
        ...(seed ? { seed } : {}),
      });

    const generated = { revision, schemaSql, operationSource, active: true };
    const dryRun = await open(inventory, generated);
    try {
      expect(dryRun.seedDiagnostics).toEqual([
        expect.objectContaining({
          code: "example_data_skipped",
          severity: "warning",
          detail: 'Field "Item" in table "Linked" needs a real value.',
        }),
      ]);
      expect(await list(dryRun, "listItems")).toEqual(
        [1, 2, 3].map((n) => ({
          id: n,
          version: 1,
          values: {
            [f(1)]: n,
            [f(2)]: `Example Title ${n}`,
            [f(3)]: n !== 2,
            [f(4)]: `2026-01-0${n}`,
            [f(5)]: n === 2 ? "Closed" : "Open",
            [f(6)]: [n === 2 ? "b" : "a"],
            [f(7)]: `https://example.invalid/${n}`,
          },
        })),
      );
      expect(await list(dryRun, "listNotes")).toEqual(
        [1, 2, 3].map((n) => ({
          id: `example-${NOTES}-${n}`,
          version: 1,
          values: { [f(31)]: `example-${NOTES}-${n}`, [f(32)]: `Example Body ${n}` },
        })),
      );
    } finally {
      await dryRun.close();
    }
    // The same example rows, keys included, every time.
    const again = await open(inventory, generated);
    try {
      expect(await list(again, "listNotes")).toEqual(
        [1, 2, 3].map((n) => expect.objectContaining({ id: `example-${NOTES}-${n}` })),
      );
    } finally {
      await again.close();
    }

    // Seed rows go in first. Example row 1 fits, row 2 collides, so the table gets no example rows.
    const mine = await open(inventory, generated, undefined, [
      {
        kind: "invoke",
        operation: "addItem",
        input: { values: { [f(1)]: 2, [f(2)]: "Mine", [f(5)]: "Open" } },
      },
    ]);
    try {
      expect(mine.seedDiagnostics.map((diagnostic) => diagnostic.detail)).toEqual([
        "addItem: A record already uses this value. Choose another value.",
        'Field "Item" in table "Linked" needs a real value.',
      ]);
      expect(await list(mine, "listItems")).toEqual([
        expect.objectContaining({ id: 2, values: expect.objectContaining({ [f(2)]: "Mine" }) }),
      ]);
      expect(await list(mine, "listNotes")).toHaveLength(3);
    } finally {
      await mine.close();
    }

    const viewer = {
      memberId: "m1",
      collections: [{ datasetId: definition.datasetId, access: "view", operations: ["listItems"] }],
    } as unknown as AppReadiness["members"][number];
    const asViewer = await open(inventory, generated, viewer);
    await asViewer.close();
    expect(asViewer.seedDiagnostics.map((entry) => entry.detail)).toEqual([
      'Table "Items" has no add action to run.',
      'Table "Linked" has no add action to run.',
      'Table "Notes" has no add action to run.',
    ]);

    const custom = await open(readOnly(candidate), approved);
    try {
      expect(custom.seedDiagnostics).toEqual([
        expect.objectContaining({
          code: "example_data_skipped",
          detail: 'Collection "Workshop" uses custom actions, so it gets no example rows.',
        }),
      ]);
      expect(await list(custom, "listBookings")).toEqual([]);
    } finally {
      await custom.close();
    }
  });
});
