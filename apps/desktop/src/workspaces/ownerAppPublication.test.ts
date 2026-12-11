import { invalidateDatasetAddresses } from "./datasetAddress";
import { describe, expect, it, vi } from "vitest";
import { compileClosedApp } from "./closedAppCompiler";
import {
  parseAppPublicationDeclaration,
  prepareLocalAppPublication,
  prepareOwnerAppPublication,
  readLocalAppSource,
} from "./ownerAppPublication";
import { type AppDatasetBinding, type DatasetRevision } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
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
  const capturePaths: string[][] = [],
    listCalls: Record<string, unknown>[] = [];
  const hooks = { onCapture: () => {}, deferredWrites: [] as string[] };
  const adapter = sourceCaptureAdapter(sources, {
    onRequest(method, params) {
      if (method === "versionedText.list") listCalls.push(params);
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
        deferredWrites: hooks.deferredWrites,
      },
    );
  return {
    declaration,
    sources,
    adapter,
    compile,
    capturePaths,
    listCalls,
    hooks,
    prepare,
    controller,
    setDeclaration(value: unknown) {
      invalidateDatasetAddresses({ workspaceId: "w" });
      sources.set("app/app.publish.json", JSON.stringify(value));
    },
  };
}

it("refuses retired app-owned backend declarations before compilation", async () => {
  const h = harness();
  await expect(h.prepare()).rejects.toThrow(
    "app/app.publish.json has an unknown key: backend. Remove it or correct its name.",
  );
  expect(h.compile).not.toHaveBeenCalled();
});

it("refuses to approve a folder without app.publish.json on this device, before reading its sources", async () => {
  const h = harness();
  h.sources.delete("app/app.publish.json");
  h.sources.set("app/index.html", "<p>Notes</p>");
  await expect(
    prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        deferredWrites: [],
        compile: h.compile,
      },
    ),
  ).rejects.toThrow("Add app.publish.json to app before approving it on this device.");
  expect(h.capturePaths).toEqual([]);
  expect(h.compile).not.toHaveBeenCalled();
});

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
});

describe("local app source revision", () => {
  const local = (h: ReturnType<typeof harness>) => ({
    adapter: h.adapter,
    signal: h.controller.signal,
    assertCurrent() {},
    deferredWrites: h.hooks.deferredWrites,
  });
  const app = { workspaceId: "w", appRoot: "app", versionId: "main" };

  it("matches the approved revision until a source file changes, and compiles nothing", async () => {
    const h = harness();
    h.setDeclaration({ entryPath: "main.ts", inputs: ["main.ts", "rules.ts"], packageMap: {} });
    h.sources.set(
      "app/main.ts",
      "import { capacity } from './rules.ts'; document.body.textContent = String(capacity);",
    );
    const { candidate } = await prepareLocalAppPublication(app, {
      ...local(h),
      compile: h.compile,
    });
    h.compile.mockClear();
    expect(await readLocalAppSource(app, local(h))).toEqual({
      sourceRevision: candidate.sourceRevision,
      sourcePaths: candidate.inputs.map((file) => file.path),
    });
    h.sources.set("app/rules.ts", "export const capacity: number = 30;");
    expect((await readLocalAppSource(app, local(h))).sourceRevision).not.toBe(
      candidate.sourceRevision,
    );
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("refuses an app in shared-with-me and a source waiting to be written", async () => {
    const h = harness();
    await expect(
      readLocalAppSource(
        { workspaceId: "w", appRoot: "shared-with-me/app", versionId: "main" },
        local(h),
      ),
    ).rejects.toThrow();
    h.hooks.deferredWrites.push("app/main.ts");
    await expect(readLocalAppSource(app, local(h))).rejects.toThrow("app/main.ts");
    expect(h.capturePaths).toEqual([]);
  });
});

describe("app.publish.json paths", () => {
  it.each([
    [undefined, "colection"],
    [1, ""],
  ] as const)("rejects unknown keys before publishing version %s: %s", async (version, key) => {
    const h = harness();
    h.setDeclaration({
      version,
      entryPath: "main.ts",
      inputs: ["main.ts"],
      packageMap: {},
      [key]: {},
    });
    await expect(h.prepare()).rejects.toThrow(`app/app.publish.json has an unknown key: ${key}.`);
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("refuses an app that needs a newer dohc before interpreting fields", () => {
    expect(() =>
      parseAppPublicationDeclaration(
        new TextEncoder().encode(`{"version":${APP_PUBLISH_VERSION + 1},"future":true}`),
        "games/island",
      ),
    ).toThrow("games/island needs a newer version of dohc. Update dohc to open it.");
  });

  it.each([undefined, 1, APP_PUBLISH_VERSION])("opens an app at level %s", (version) => {
    const declared = parseAppPublicationDeclaration(
      new TextEncoder().encode(
        JSON.stringify({ version, entryPath: "main.ts", inputs: ["main.ts"] }),
      ),
      "app",
    );
    expect(declared.entryPath).toBe("app/main.ts");
  });

  it.each(["2", 0, 1.5])("refuses the invalid level %j", (version) => {
    expect(() =>
      parseAppPublicationDeclaration(
        new TextEncoder().encode(JSON.stringify({ version, entryPath: "main.ts" })),
        "app",
      ),
    ).toThrow(
      `app/app.publish.json has an invalid version. Set version to ${APP_PUBLISH_VERSION}.`,
    );
  });

  it("refuses a newer app before reading the dataset.json beside it", async () => {
    const h = harness();
    h.setDeclaration({ version: APP_PUBLISH_VERSION + 1, entryPath: "main.ts" });
    h.sources.set("app/dataset.json", '{"a feature this build lacks":true}');
    await expect(
      prepareLocalAppPublication(
        { workspaceId: "w", appRoot: "app", versionId: "main" },
        {
          adapter: h.adapter,
          signal: h.controller.signal,
          assertCurrent() {},
          deferredWrites: [],
          compile: h.compile,
        },
      ),
    ).rejects.toThrow("app needs a newer version of dohc. Update dohc to open it.");
    expect(h.compile).not.toHaveBeenCalled();
  });

  const manifest = {
    entryPath: "main.ts",
    inputs: ["main.ts", "deps/greeting.js", "../shared/theme.css"],
    packageMap: { greeting: "deps/greeting.js" },
  };
  const place = (
    h: ReturnType<typeof harness>,
    root: string,
    parent: string,
    value: unknown = manifest,
  ) => {
    h.sources.clear();
    h.sources.set(`${root}/app.publish.json`, JSON.stringify(value));
    h.sources.set(
      `${root}/main.ts`,
      "import greeting from 'greeting'; import '../shared/theme.css'; document.body.textContent = greeting;",
    );
    h.sources.set(`${root}/deps/greeting.js`, "export default 'Hello';");
    h.sources.set(`${parent}shared/theme.css`, "body { color: teal }");
  };

  it.each([
    ["app", ""],
    ["trip/app", "trip/"],
  ])(
    "resolves every path from the app folder at %s, so a moved folder publishes unchanged",
    async (root, parent) => {
      const h = harness();
      place(h, root, parent);
      const { candidate, files } = await h.prepare(root, [root, `${parent}shared`]);
      expect(candidate.entryPath).toBe(`${root}/main.ts`);
      expect(candidate.inputs.map((file) => file.path)).toEqual(
        [
          `${root}/app.publish.json`,
          `${root}/deps/greeting.js`,
          `${root}/main.ts`,
          `${parent}shared/theme.css`,
        ].sort(),
      );
      expect(candidate.packageMap).toEqual({ greeting: `${root}/deps/greeting.js` });
      expect(files.map((file) => file.path)).toEqual(["bundle.css", "bundle.js"]);
      expect(h.listCalls).toEqual([{ versionId: "main", limit: 500, afterPath: `${root}/` }]);
    },
  );

  it.each([
    ["../../main.ts", "app/app.publish.json lists ../../main.ts, which is outside the workspace."],
    ["", "app/app.publish.json names no file in entryPath."],
  ])("names the path in %j and why it cannot be published", async (entryPath, message) => {
    const h = harness();
    place(h, "app", "", { entryPath, inputs: [entryPath], packageMap: {} });
    await expect(h.prepare("app", ["app", "shared"])).rejects.toThrow(message);
    expect(h.compile).not.toHaveBeenCalled();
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
      "app/my notes.js": "",
      "other/index.html": "<p>Other</p>",
    });
    const { candidate, files } = await h.prepare();
    expect(h.capturePaths).toEqual([["app/index.html", "app/App.JS", "app/style.css"]]);
    expect(candidate.entryPath).toBe("app/index.html");
    expect(candidate.capabilities).toEqual([]);
    expect(candidate.dependencies).toEqual(["app/App.JS", "app/index.html", "app/style.css"]);
    expect(files.map((file) => file.path)).toEqual(["bundle.js", "page.json"]);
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
    let value: unknown = declaration;
    if (kind === "stale") value = { ...declaration, dataset: { ...reference, revision: 2 } };
    if (kind === "unknown")
      value = { ...declaration, dataset: { ...reference, operationIds: [id(99)] } };
    if (kind === "source")
      value = { ...declaration, dataset: { ...reference, source: "replace rules" } };
    if (kind === "operations")
      value = {
        ...declaration,
        dataset: {
          ...reference,
          operations: [{ name: "submit", access: "link", readOnly: true }],
        },
      };
    if (kind === "backend") value = { ...declaration, backend };
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration(value);
    await expect(h.prepare()).rejects.toThrow();
    expect(h.compile).not.toHaveBeenCalled();
    if (["source", "operations", "backend"].includes(kind)) expect(resolve).not.toHaveBeenCalled();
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
    h2.sources.set(
      "app/dataset.json",
      JSON.stringify({
        formatVersion: 2,
        datasetId: approved.datasetId,
        name: "Events",
        operationsPath: "backend.ts",
        tables: [
          { sqlName: "events", primaryKey: "id", fields: [{ sqlColumn: "id", type: "text" }] },
        ],
        operations: [{ name: "submit", table: "events", kind: "create", fields: ["id"] }],
      }),
    );
    h2.setDeclaration({ version: 1, entryPath: "main.tsx" });
    h2.hooks.onCapture = () => {
      h2.sources.set("app/dataset.json", `${h2.sources.get("app/dataset.json")!} `);
    };
    await expect(h2.prepare()).rejects.toThrow(/app\/dataset\.json changed while dohc prepared/);
    expect(h2.compile).not.toHaveBeenCalled();
  });

  it("prepares multi-Collection manifests for shared links and local apps", async () => {
    const secondFields = approved.definition.tables[0]!.fields.map((field, index) => ({
      ...field,
      fieldId: id(12 + index),
    }));
    const secondDef = {
      ...approved.definition,
      datasetId: id(10),
      name: "Workouts",
      schemaPath: "workouts/schema.sql",
      operationsPath: "workouts/operations.js",
      tables: [
        {
          ...approved.definition.tables[0]!,
          tableId: id(11),
          fields: secondFields,
        },
      ],
      operations: [
        {
          ...approved.definition.operations[0]!,
          operationId: id(15),
          tableId: id(11),
          fieldIds: [secondFields[0]!.fieldId],
        },
      ],
    };
    const secondApproved = describeDatasetRevision({
      definition: secondDef,
      revision: 1,
      schemaSql: "CREATE TABLE responses(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL);",
      operationSource: "globalThis.operations={submit(){return {ok:true};}};",
    });
    const byId = new Map([
      [approved.datasetId, approved],
      [secondApproved.datasetId, secondApproved],
    ]);
    const h = harness(async (lookup) => {
      const found = byId.get(lookup.datasetId);
      if (!found) throw new Error("missing");
      return found;
    });
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.sources.set("workouts/dataset.json", JSON.stringify(secondDef));
    h.setDeclaration({
      version: 1,
      entryPath: "main.ts",
      datasets: {
        workouts: {
          kind: "dataset",
          datasetPath: "workouts/dataset.json",
          operations: ["submit"],
        },
        expenses: {
          kind: "dataset",
          datasetPath: "private/dataset.json",
          operations: ["submit"],
        },
      },
    });
    expect(
      (await h.prepare()).candidate.capabilities.map((cap) =>
        cap.kind === "dataset" ? cap.alias : null,
      ),
    ).toEqual(["expenses", "workouts"]);

    // Local preparation succeeds and sorts capabilities deterministically with aliases preserved.
    const localPrepared = await prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        deferredWrites: [],
        adapter: h.adapter,
        compile: h.compile,
        signal: new AbortController().signal,
        assertCurrent() {},
        resolveDatasetRevision: async (lookup) => byId.get(lookup.datasetId)!,
      },
    );
    expect(
      localPrepared.candidate.capabilities.map((cap) =>
        cap.kind === "dataset" ? [cap.alias, cap.datasetId, cap.name] : [],
      ),
    ).toEqual([
      ["expenses", approved.datasetId, "Registrations"],
      ["workouts", secondApproved.datasetId, "Workouts"],
    ]);

    // Duplicate datasetId across two aliases is refused.
    h.setDeclaration({
      version: 1,
      entryPath: "main.ts",
      datasets: {
        a: { kind: "dataset", datasetPath: "private/dataset.json", operations: ["submit"] },
        b: { kind: "dataset", datasetPath: "private/dataset.json", operations: ["submit"] },
      },
    });
    await expect(
      prepareLocalAppPublication(
        { workspaceId: "w", appRoot: "app", versionId: "main" },
        {
          deferredWrites: [],
          adapter: h.adapter,
          compile: h.compile,
          signal: new AbortController().signal,
          assertCurrent() {},
          resolveDatasetRevision: async (lookup) => byId.get(lookup.datasetId)!,
        },
      ),
    ).rejects.toThrow(/more than once/);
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
    prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        deferredWrites: [],
        compile: h.compile,
      },
    );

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

describe("the work summary in app.publish.json", () => {
  const declaration = { entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} };
  const local = (h: ReturnType<typeof harness>, personal = false) =>
    prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        deferredWrites: [],
        compile: h.compile,
        ...(personal
          ? { resolveDatasetCapability: () => Promise.reject(new Error("unused")) }
          : {}),
      },
    );

  it("refuses a Personal app before compiling it", async () => {
    const h = harness();
    h.setDeclaration({ ...declaration, workSummary: true });
    await expect(local(h, true)).rejects.toThrow(
      'This app reads the daily work summary, which only the workspace owner\'s own apps can do. Its author can remove "workSummary" from its app.publish.json.',
    );
    expect(h.compile).not.toHaveBeenCalled();
  });
});

describe("agent messages in app.publish.json", () => {
  const declaration = { entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} };
  const local = (h: ReturnType<typeof harness>, personal = false) =>
    prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        deferredWrites: [],
        compile: h.compile,
        ...(personal
          ? { resolveDatasetCapability: () => Promise.reject(new Error("unused")) }
          : {}),
      },
    );

  it("binds the request into what the owner approves", async () => {
    const h = harness();
    h.setDeclaration({ ...declaration, agent: true });
    expect((await local(h)).candidate.agent).toBe(true);
  });

  it("binds a visitor sign-in into what the owner approves, and accepts only true", async () => {
    const h = harness();
    h.setDeclaration({ ...declaration, signIn: true });
    expect((await local(h)).candidate.signIn).toBe(true);
    h.setDeclaration({ ...declaration, signIn: "yes" });
    await expect(local(h)).rejects.toThrow("signIn must be true.");
  });
});
