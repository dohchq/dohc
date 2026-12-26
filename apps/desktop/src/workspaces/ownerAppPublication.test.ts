import { DaemonRefusalError } from "@dohc/workspace-engine-client";
import { invalidateDatasetAddresses } from "./datasetAddress";
import { describe, expect, it, vi } from "vitest";
import { compileClosedApp } from "./closedAppCompiler";
import { appSourceNameAdvice } from "./closedAppPage";
import {
  parseAppPublicationDeclaration,
  prepareLocalAppPublication,
  prepareOwnerAppPublication,
  readLocalAppSource,
} from "./ownerAppPublication";
import { type AppDatasetBinding, type DatasetRevision } from "@dohc/security-contract/dataset";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { newApp, planNewApp } from "@dohc/workspace-core/app-source";
import { APP_PUBLISH_VERSION } from "@dohc/workspace-contracts/file-version";

const backend = {
  entryPath: "app/backend.ts",
  schemaPath: "app/schema.sql",
  dataPath: "private/registrations.sqlite",
  schemaVersion: 1,
  operations: [
    { name: "register", access: "link", readOnly: false },
    { name: "list", access: "owner", readOnly: true },
  ],
  tables: [
    { name: "registrations", primaryKey: "id", readOperation: "list", writeOperation: "register" },
  ],
};
function harness(
  resolveDatasetRevision?: (binding: AppDatasetBinding) => Promise<DatasetRevision>,
) {
  const declaration = {
    entryPath: "main.ts",
    inputs: ["main.ts", "backend.ts", "schema.sql", "rules.ts"],
    packageMap: {},
    backend,
  };
  const sources = new Map<string, string | Uint8Array>([
    ["app/app.publish.json", JSON.stringify(declaration)],
    ["app/main.ts", "document.body.textContent = 'Register';"],
    [
      "app/backend.ts",
      "import { capacity } from './rules.ts'; globalThis.operations = { register: () => capacity, list: () => [] };",
    ],
    ["app/rules.ts", "export const capacity: number = 20;"],
    ["app/schema.sql", "CREATE TABLE registrations(id TEXT PRIMARY KEY);"],
  ]);
  const capturePaths: string[][] = [];
  const hooks = { onCapture: () => {}, deferredWrites: [] as string[], selected: [] as string[] };
  const adapter = sourceCaptureAdapter(sources, {
    onRequest(method, params) {
      if (method === "versionedText.captureSources") {
        capturePaths.push(params.paths as string[]);
        if (capturePaths.length > 1) hooks.onCapture();
      }
    },
  });
  const compile = vi.fn(compileClosedApp);
  const controller = new AbortController();
  const prepare = (appRoot = "app", shared = [appRoot]) =>
    prepareOwnerAppPublication(
      { workspaceId: "w", appRoot, shareId: "s", grantId: "g" },
      {
        shareId: "s",
        grantId: "g",
        generation: 1,
        status: "active",
        revokedAtMs: null,
        selector: { paths: shared, versionId: null },
      },
      {
        adapter,
        compile,
        signal: controller.signal,
        assertCurrent() {},
        resolveDatasetRevision,
        onSelected: (paths) => hooks.selected.push(...paths),
        deferredWrites: hooks.deferredWrites,
      },
    );
  return {
    sources,
    adapter,
    compile,
    capturePaths,
    hooks,
    prepare,
    controller,
    setDeclaration(value: unknown) {
      invalidateDatasetAddresses({ workspaceId: "w" });
      sources.set("app/app.publish.json", JSON.stringify(value));
    },
  };
}

const localDeps = (h: ReturnType<typeof harness>) => ({
  adapter: h.adapter,
  signal: h.controller.signal,
  assertCurrent() {},
  deferredWrites: h.hooks.deferredWrites,
});
const app = { workspaceId: "w", appRoot: "app", versionId: "main" };

describe("the starter app New app creates", () => {
  const review = (sources: Map<string, string>, appRoot: string) =>
    prepareLocalAppPublication(
      { workspaceId: "w", appRoot, versionId: "main" },
      {
        adapter: sourceCaptureAdapter(sources),
        signal: new AbortController().signal,
        assertCurrent() {},
        deferredWrites: [],
        compile: compileClosedApp,
      },
    );
  const starter = (sources: Map<string, string>, appRoot: string) => {
    const plan = planNewApp({ appRoot, folder: "missing" });
    if (!plan.ok) throw new Error(plan.reason);
    for (const file of plan.files) sources.set(file.path, file.content);
  };

  it("prepares for approval on this device, and so does a second one", async () => {
    const sources = new Map<string, string>();
    const first = newApp([]).root;
    starter(sources, first);
    const second = newApp([first]).root;
    expect([first, second]).toEqual(["new-app", "new-app-2"]);
    starter(sources, second);
    for (const appRoot of [first, second]) {
      const { candidate } = await review(sources, appRoot);
      expect(candidate.entryPath).toBe(`${appRoot}/src/App.tsx`);
    }
  });

  it("prepares an app in a folder whose name has a space, with or without app.publish.json", async () => {
    const sources = new Map<string, string>();
    starter(sources, "Stock board");
    expect((await review(sources, "Stock board")).candidate.entryPath).toBe(
      "Stock board/src/App.tsx",
    );
    sources.set(
      "Tide clock/index.html",
      '<!doctype html><link rel="stylesheet" href="tide styles.css">',
    );
    sources.set("Tide clock/tide styles.css", "body { color: teal; }");
    const { candidate } = await review(sources, "Tide clock");
    expect(candidate.inputs.map((file) => file.path)).toEqual([
      "Tide clock/index.html",
      "Tide clock/tide styles.css",
    ]);
  });

  it("still names the rename for a folder whose name has a symbol", async () => {
    const sources = new Map<string, string>();
    starter(sources, "Q&A board");
    await expect(review(sources, "Q&A board")).rejects.toThrow(
      "Rename the folder Q&A board without spaces or symbols, such as qa-board",
    );
  });

  it("names the rename for a file name with a symbol or with a space at its start or end", () => {
    const rename = "Rename it without spaces or symbols, then publish again.";
    expect(appSourceNameAdvice("Q&A board/a.js")).toBe(rename);
    expect(appSourceNameAdvice(" Stock board/a.js")).toBe(rename);
    expect(appSourceNameAdvice("Stock board /a.js")).toBe(rename);
  });
});

describe("local app source revision", () => {
  it("can decline a manifest app before capturing or parsing even a broken declaration", async () => {
    const h = harness();
    h.sources.set("app/app.publish.json", "{");
    await expect(
      prepareLocalAppPublication(app, {
        ...localDeps(h),
        compile: h.compile,
        onManifest() {
          throw new Error("Needs app access");
        },
      }),
    ).rejects.toThrow("Needs app access");
    expect(h.capturePaths).toEqual([]);
  });

  it("matches the approved revision until a source file changes, and compiles nothing", async () => {
    const h = harness();
    h.setDeclaration({ entryPath: "main.ts", inputs: ["main.ts", "rules.ts"], packageMap: {} });
    h.sources.set(
      "app/main.ts",
      "import { capacity } from './rules.ts'; document.body.textContent = String(capacity);",
    );
    const { candidate } = await prepareLocalAppPublication(app, {
      ...localDeps(h),
      compile: h.compile,
    });
    h.compile.mockClear();
    expect(await readLocalAppSource(app, localDeps(h))).toEqual({
      datasets: [],
      sourceRevision: candidate.sourceRevision,
      sourcePaths: candidate.inputs.map((file) => file.path),
    });
    h.sources.set("app/rules.ts", "export const capacity: number = 30;");
    expect((await readLocalAppSource(app, localDeps(h))).sourceRevision).not.toBe(
      candidate.sourceRevision,
    );
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("refuses an app in shared-with-me and a source waiting to be written", async () => {
    const h = harness();
    await expect(
      readLocalAppSource(
        { workspaceId: "w", appRoot: "shared-with-me/app", versionId: "main" },
        localDeps(h),
      ),
    ).rejects.toThrow();
    h.hooks.deferredWrites.push("app/main.ts");
    await expect(readLocalAppSource(app, localDeps(h))).rejects.toThrow("app/main.ts");
    expect(h.capturePaths).toEqual([]);
  });
});

describe("app.publish.json paths", () => {
  it("refuses an app that needs a newer dohc before interpreting fields", () => {
    expect(() =>
      parseAppPublicationDeclaration(
        new TextEncoder().encode(`{"version":${APP_PUBLISH_VERSION + 1},"future":true}`),
        "games/island",
      ),
    ).toThrow("games/island needs a newer version of dohc. Update dohc to open it.");
  });
});

describe("app without app.publish.json", () => {
  const page = (h: ReturnType<typeof harness>, files: Record<string, string>) => {
    h.sources.clear();
    for (const [path, text] of Object.entries(files)) h.sources.set(path, text);
  };

  it("publishes its folder as a static page with no capabilities", async () => {
    const h = harness();
    page(h, {
      "app/index.html":
        '<!doctype html><link rel="stylesheet" href="style.css"><h1>Trip</h1><script src="App.JS"></script>',
      "app/style.css": "h1 { color: red }",
      "app/App.JS": "document.title = 'Trip';",
      "app/notes.md": "# Notes",
      "app/dohc.json": "{}",
      "app/my&notes.js": "",
      "other/index.html": "<p>Other</p>",
    });
    const { candidate, files } = await h.prepare();
    expect(h.capturePaths).toEqual([["app/App.JS", "app/index.html", "app/style.css"]]);
    expect(candidate.entryPath).toBe("app/index.html");
    expect(candidate.capabilities).toEqual([]);
    expect(candidate.dependencies).toEqual(["app/App.JS", "app/index.html", "app/style.css"]);
    expect(files.map((file) => file.path)).toEqual(["bundle.js", "page.json"]);
  });

  it("prepares on this device the same files, with no capabilities, as it publishes", async () => {
    const h = harness();
    page(h, {
      "app/index.html": '<!doctype html><h1>Trip</h1><script src="app.js"></script>',
      "app/app.js": "document.title = 'Trip';",
      "app/dataset.json": "{}",
      "app/guests/dataset.json": "{}",
      "app/guests/rows.json": "[]",
    });
    const published = await h.prepare();
    // The descriptor informs selection but is not included in the app.
    expect(h.capturePaths).toEqual([["app/dataset.json"], ["app/app.js", "app/index.html"]]);
    const local = await prepareLocalAppPublication(app, { ...localDeps(h), compile: h.compile });
    expect(local.candidate.capabilities).toEqual([]);
    expect(local.candidate.dependencies).toEqual(["app/app.js", "app/index.html"]);
    expect(local.candidate).toEqual(published.candidate);
  });

  it("lists each source file that holds a likely secret token by path and prefix, never the token", async () => {
    const h = harness();
    const token = `ghp_${"a".repeat(30)}`;
    page(h, {
      "app/index.html": '<!doctype html><h1>Trip</h1><script src="app.js"></script>',
      "app/app.js": `fetch("https://api.github.com", { headers: { authorization: "${token}" } });`,
    });
    const { likelySecrets } = await h.prepare();
    expect(likelySecrets).toEqual([{ path: "app/app.js", prefix: "ghp_" }]);
    expect(JSON.stringify(likelySecrets)).not.toContain(token);
  });
});

describe("owner dataset publication", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const approved: DatasetRevision = {
    datasetId: id(1),
    revision: 1,
    revisionSha256: "a".repeat(64),
    definitionSha256: "b".repeat(64),
    schemaSha256: "c".repeat(64),
    operationsSha256: "d".repeat(64),
    definition: {
      formatVersion: 1,
      datasetId: id(1),
      name: "Registrations",
      schemaPath: "private/schema.sql",
      operationsPath: "private/operations.js",
      tables: [
        {
          tableId: id(2),
          name: "People",
          sqlName: "people",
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
          ],
        },
      ],
      operations: [
        {
          operationId: id(4),
          name: "submit",
          label: "Submit",
          tableId: id(2),
          kind: "create",
          access: "link",
          readOnly: false,
          fieldIds: [],
        },
        {
          operationId: id(5),
          name: "list",
          label: "List",
          tableId: id(2),
          kind: "read",
          access: "owner",
          readOnly: true,
          fieldIds: [id(3)],
        },
      ],
    },
  };
  const eventsDescriptor = JSON.stringify({
    formatVersion: 2,
    datasetId: approved.datasetId,
    name: "Events",
    operationsPath: "backend.ts",
    tables: [{ sqlName: "events", primaryKey: "id", fields: [{ sqlColumn: "id", type: "text" }] }],
    operations: [{ name: "submit", table: "events", kind: "create", fields: ["id"] }],
  });
  const binding: AppDatasetBinding = {
    kind: "dataset",
    datasetId: approved.datasetId,
    revision: approved.revision,
    revisionSha256: approved.revisionSha256,
    operationIds: [id(4)],
  };
  const { datasetId: _, ...fields } = binding;
  const reference = { ...fields, datasetPath: "private/dataset.json" };
  const declaration = {
    entryPath: "main.ts",
    inputs: ["main.ts"],
    packageMap: {},
    dataset: reference,
  };

  it("captures and compiles only frontend sources and derives dispatch metadata from the catalog", async () => {
    const resolve = vi.fn(async () => approved);
    const h = harness(resolve);
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration(declaration);
    const { candidate, files } = await h.prepare();
    expect(resolve).toHaveBeenCalledWith(binding);
    expect(h.compile).toHaveBeenCalledTimes(1);
    expect(h.capturePaths).toEqual([
      ["app/app.publish.json"],
      ["app/app.publish.json", "app/main.ts"],
      ["private/dataset.json"],
    ]);
    expect(h.hooks.selected).toEqual([
      "app/app.publish.json",
      "app/main.ts",
      "private/dataset.json",
    ]);
    expect(files.map((file) => file.path)).toEqual(["bundle.js"]);
    expect(candidate.capabilities).toEqual([
      {
        ...binding,
        name: approved.definition.name,
        operations: [{ operationId: id(4), name: "submit", access: "link", readOnly: false }],
      },
    ]);
  });

  it.each(["stale", "backend"])("refuses %s dataset bindings before compilation", async (kind) => {
    const resolve = vi.fn(async () => approved);
    const h = harness(resolve);
    const value =
      kind === "stale"
        ? { ...declaration, dataset: { ...reference, revision: 2 } }
        : { ...declaration, backend };
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration(value);
    await expect(h.prepare()).rejects.toThrow();
    expect(h.compile).not.toHaveBeenCalled();
    if (kind === "backend") expect(resolve).not.toHaveBeenCalled();
  });

  it("finds a list an app names by its id among the ones set up here, and no other", async () => {
    const known = vi.fn(async (binding: AppDatasetBinding) => {
      if (binding.datasetId !== approved.datasetId) throw new Error("No such Collection here");
      return approved;
    });
    const h = harness(known);
    h.setDeclaration({ ...declaration, dataset: { ...fields, datasetId: approved.datasetId } });
    const { candidate } = await h.prepare();
    expect(candidate.capabilities).toEqual([
      expect.objectContaining({ datasetId: approved.datasetId, name: approved.definition.name }),
    ]);
    h.compile.mockClear();
    h.setDeclaration({ ...declaration, dataset: { ...fields, datasetId: id(99) } });
    await expect(h.prepare()).rejects.toThrow("No such Collection here");
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("leaves Collection operations out of static pages without a manifest", async () => {
    const h = harness();
    h.sources.clear();
    h.sources.set("app/index.html", "<!doctype html><h1>Events</h1>");
    h.sources.set("app/backend.ts", "export const operations = {};");
    h.sources.set("app/dataset.json", eventsDescriptor);
    const first = await h.prepare();
    expect(h.capturePaths).toEqual([["app/dataset.json"], ["app/index.html"]]);
    h.sources.set("app/backend.ts", "export const operations = {submit: () => {}};");
    expect((await h.prepare()).candidate.sourceRevision).toBe(first.candidate.sourceRevision);
  });

  it.each(["oversized", "live"])(
    "keeps unrelated %s dataset.json out of static captures",
    async (kind) => {
      const h = harness();
      h.sources.clear();
      h.sources.set("app/index.html", "<!doctype html><h1>Events</h1>");
      h.sources.set("app/dataset.json", kind === "oversized" ? " ".repeat(262145) : "{}");
      if (kind === "live") {
        const list = h.adapter.listTextFileMetadata.bind(h.adapter);
        vi.spyOn(h.adapter, "listTextFileMetadata").mockImplementation(async (input) =>
          (await list(input)).map((file) =>
            file.path === "app/dataset.json" ? { ...file, hasYdocMarker: true } : file,
          ),
        );
      }
      await h.prepare();
      expect(h.capturePaths).toEqual([["app/index.html"]]);
    },
  );

  it("reports the offending descriptor and its actual capture bound", async () => {
    const h = harness();
    h.sources.clear();
    h.sources.set("app/index.html", "<!doctype html><h1>Events</h1>");
    h.setDeclaration({ version: 1, entryPath: "index.html" });
    h.sources.set("app/dataset.json", " ".repeat(262145));
    const capture = h.adapter.captureSourceMetadata.bind(h.adapter);
    vi.spyOn(h.adapter, "captureSourceMetadata")
      .mockImplementationOnce(capture)
      .mockRejectedValueOnce(
        new DaemonRefusalError(
          { code: "INVALID_PARAMS", message: "invalid-input", retry: "no" },
          undefined,
        ),
      );
    await expect(h.prepare()).rejects.toThrow(
      "app/dataset.json exceeds the 262144 byte limit (262145 bytes observed).",
    );
  });

  it("fails closed when a co-located dataset.json is malformed or changes mid-capture", async () => {
    const h = harness(async () => approved);
    h.sources.clear();
    h.sources.set("app/main.tsx", "console.log(1);");
    h.sources.set("app/operations.js", "export const operations = {};");
    h.sources.set("app/dataset.json", "{ broken json");
    h.setDeclaration({ version: 1, entryPath: "main.tsx" });
    await expect(h.prepare()).rejects.toThrow(/could not read app\/dataset\.json/);
    expect(h.compile).not.toHaveBeenCalled();

    // Direct parse without discovery refuses omitted inputs instead of silently dropping sibling files.
    expect(() =>
      parseAppPublicationDeclaration(
        new TextEncoder().encode(JSON.stringify({ version: 1, entryPath: "main.tsx" })),
        "app",
      ),
    ).toThrow(/folder discovery is required/);

    // Mid-capture change to co-located dataset.json fails closed instead of using stale exclusions.
    const h2 = harness(async () => approved);
    h2.sources.clear();
    h2.sources.set("app/main.tsx", "console.log(1);");
    h2.sources.set("app/backend.ts", "export const operations = {};");
    h2.sources.set("app/dataset.json", eventsDescriptor);
    h2.setDeclaration({ version: 1, entryPath: "main.tsx" });
    h2.hooks.onCapture = () => {
      h2.sources.set("app/dataset.json", `${h2.sources.get("app/dataset.json")!} `);
    };
    await expect(h2.prepare()).rejects.toThrow(/app\/dataset\.json changed while dohc prepared/);
    expect(h2.compile).not.toHaveBeenCalled();
  });
});

describe("outside calls in app.publish.json", () => {
  const external = {
    usage: {
      method: "GET",
      url: "https://api.example.com/v1/usage",
      secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
    },
    events: {
      method: "POST",
      url: "https://api.example.com/v1/events",
      body: { limit: 10 },
      secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
      maxResponseBytes: 4096,
    },
  };
  const local = (h: ReturnType<typeof harness>) =>
    prepareLocalAppPublication(app, { ...localDeps(h), compile: h.compile });

  it("binds the declared calls, in name order, into what the owner approves", async () => {
    const h = harness();
    h.setDeclaration({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {}, external });
    const prepared = await local(h);
    expect(prepared.candidate.external?.map((operation) => operation.name)).toEqual([
      "events",
      "usage",
    ]);
    expect(prepared.candidate.external?.[0]).toMatchObject({
      method: "POST",
      host: "api.example.com",
      path: "/v1/events",
      access: "owner",
      response: { maxBytes: 4096 },
    });
  });

  it("refuses to share an app that also creates Collection files, before capturing it", async () => {
    const h = harness();
    h.setDeclaration({
      entryPath: "main.ts",
      inputs: ["main.ts"],
      packageMap: {},
      external,
      collection: {
        kind: "collection-create",
        collectionPath: "../Signups",
        allowedFields: ["name"],
        requiredFields: ["name"],
        readFields: [],
      },
    });
    h.sources.set("Signups/collection.yaml", "name: Signups");
    await expect(h.prepare("app", ["app", "Signups"])).rejects.toThrow(
      "Apps that create Collection files can't call outside services when shared.",
    );
    expect(h.compile).not.toHaveBeenCalled();
  });
});
