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

it.each(["app/index.html", "app/new-file.js", "shared/theme.css"])(
  "refuses a waiting app source %s before reading stale sources",
  async (path) => {
    const h = harness();
    h.setDeclaration({
      entryPath: "main.ts",
      inputs: ["main.ts", "../shared/theme.css"],
      packageMap: {},
    });
    h.sources.set("shared/theme.css", "body {}");
    h.hooks.deferredWrites.push(path);
    await expect(h.prepare("app", ["app", "shared"])).rejects.toThrow(path);
    expect(h.compile).not.toHaveBeenCalled();
  },
);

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

  it("names the rename that lets a folder an earlier build made publish", async () => {
    const sources = new Map<string, string>();
    starter(sources, "New app");
    await expect(review(sources, "New app")).rejects.toThrow(
      "Rename the folder New app without spaces or symbols, such as new-app",
    );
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

  it("reads a file app.publish.json adds, and ignores files it does not list", async () => {
    const h = harness();
    h.setDeclaration({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} });
    const before = await readLocalAppSource(app, local(h));
    h.sources.set("app/notes.txt", "not part of the app");
    expect(await readLocalAppSource(app, local(h))).toEqual(before);
    h.setDeclaration({ entryPath: "main.ts", inputs: ["main.ts", "rules.ts"], packageMap: {} });
    const after = await readLocalAppSource(app, local(h));
    expect(after.sourcePaths).toEqual(["app/app.publish.json", "app/main.ts", "app/rules.ts"]);
    expect(after.sourceRevision).not.toBe(before.sourceRevision);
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
  it.each([undefined, 1])("reads version %s", (version) => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ version, entryPath: "main.ts", inputs: ["main.ts"], packageMap: {} }),
    );
    expect(parseAppPublicationDeclaration(bytes, "app").entryPath).toBe("app/main.ts");
  });

  it.each([
    [undefined, "colection"],
    [1, "colection"],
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

  it("names the manifest path when app.publish.json is not valid JSON", () => {
    expect(() =>
      parseAppPublicationDeclaration(new TextEncoder().encode("{bad json"), "apps/shop"),
    ).toThrow(/apps\/shop\/app\.publish\.json is not valid JSON \(at .+\)\. Check its syntax\./);
  });

  it.each(["react", "react/jsx-runtime", "react-dom/client", "scheduler", "dohc/ui"])(
    "refuses packageMap override for built-in package %s",
    (specifier) => {
      expect(() =>
        parseAppPublicationDeclaration(
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              entryPath: "main.tsx",
              inputs: ["main.tsx", "fake.js"],
              packageMap: { [specifier]: "fake.js" },
            }),
          ),
          "app",
        ),
      ).toThrow(/maps built-in package/);
    },
  );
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

  it("names a listed file that does not exist, such as a path written from the workspace root", async () => {
    const h = harness();
    place(h, "app", "", { entryPath: "app/main.ts", inputs: ["app/main.ts"], packageMap: {} });
    await expect(h.prepare("app", ["app", "shared"])).rejects.toThrow(
      "app/app.publish.json lists app/app/main.ts, which does not exist. Write its paths relative to app.",
    );
    expect(h.capturePaths).toEqual([
      ["app/app.publish.json"],
      ["app/app.publish.json", "app/app/main.ts"],
    ]);
    expect(h.compile).not.toHaveBeenCalled();
  });

  it.each([
    ["../../main.ts", "app/app.publish.json lists ../../main.ts, which is outside the workspace."],
    [
      "/main.ts",
      "app/app.publish.json lists /main.ts. Write the path relative to app, without a leading /.",
    ],
    ["", "app/app.publish.json names no file in entryPath."],
  ])("names the path in %j and why it cannot be published", async (entryPath, message) => {
    const h = harness();
    place(h, "app", "", { entryPath, inputs: [entryPath], packageMap: {} });
    await expect(h.prepare("app", ["app", "shared"])).rejects.toThrow(message);
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("names a file beside the folder that the chosen link does not share", async () => {
    const h = harness();
    place(h, "app", "");
    await expect(h.prepare("app", ["app"])).rejects.toThrow(
      "app/app.publish.json lists shared/theme.css, which is outside this link's shared files. Move the file inside app, or create a link whose paths include it.",
    );
    expect(h.capturePaths).toEqual([["app/app.publish.json"]]);
  });

  it("names multiple out-of-selector paths and caps long lists with an actionable fix", async () => {
    const h = harness();
    h.sources.clear();
    h.sources.set(
      "tournament/spectator/app.publish.json",
      JSON.stringify({
        version: 1,
        entryPath: "../spectator.tsx",
        inputs: ["../spectator.tsx", "../shared/bracket.ts", "../shared/theme.css", "local.ts"],
        packageMap: {},
      }),
    );
    h.sources.set("tournament/spectator.tsx", "console.log(1);");
    h.sources.set("tournament/shared/bracket.ts", "export const x = 1;");
    h.sources.set("tournament/shared/theme.css", "body {}");
    h.sources.set("tournament/spectator/local.ts", "export const y = 2;");
    await expect(h.prepare("tournament/spectator", ["tournament/spectator"])).rejects.toThrow(
      "tournament/spectator/app.publish.json lists tournament/spectator.tsx, tournament/shared/bracket.ts, tournament/shared/theme.css, which are outside this link's shared files. Move those files inside tournament/spectator, or create a link whose paths include them.",
    );
    expect(h.capturePaths).toEqual([["tournament/spectator/app.publish.json"]]);

    const manyInputs = [
      "../shared/a.ts",
      "../shared/b.ts",
      "../shared/c.ts",
      "../shared/d.ts",
      "../shared/e.ts",
      "../shared/f.ts",
    ];
    h.sources.set(
      "tournament/spectator/app.publish.json",
      JSON.stringify({
        version: 1,
        entryPath: "../shared/a.ts",
        inputs: manyInputs,
        packageMap: {},
      }),
    );
    await expect(h.prepare("tournament/spectator", ["tournament/spectator"])).rejects.toThrow(
      "tournament/spectator/app.publish.json lists tournament/shared/a.ts, tournament/shared/b.ts, tournament/shared/c.ts, tournament/shared/d.ts, tournament/shared/e.ts (and 1 more), which are outside this link's shared files. Move those files inside tournament/spectator, or create a link whose paths include them.",
    );
  });

  it("names the missing app.publish.json after the engine refuses to capture it", async () => {
    const h = harness();
    place(h, "app", "");
    h.hooks.onCapture = () => {
      h.sources.delete("app/app.publish.json");
    };
    await expect(h.prepare("app", ["app", "shared"])).rejects.toThrow(
      "app/app.publish.json changed while dohc prepared the app. Prepare the app again.",
    );
    expect(h.listCalls).toEqual([
      { versionId: "main", limit: 500, afterPath: "app/" },
      { versionId: "main", limit: 500 },
    ]);
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("names a file that disappears while dohc captures the app", async () => {
    const h = harness();
    place(h, "app", "");
    h.hooks.onCapture = () => {
      h.sources.delete("app/deps/greeting.js");
    };
    await expect(h.prepare("app", ["app", "shared"])).rejects.toThrow(
      "app/app.publish.json lists app/deps/greeting.js, which does not exist. Write its paths relative to app.",
    );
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

  it("does not read a binary source file for likely secret tokens", async () => {
    const h = harness();
    page(h, {
      "app/index.html": '<!doctype html><h1>Trip</h1><img src="logo.png">',
    });
    h.sources.set(
      "app/logo.png",
      Uint8Array.from([0x89, ...new TextEncoder().encode(`PNG ghp_${"a".repeat(30)}`)]),
    );
    const { likelySecrets } = await h.prepare();
    expect(h.capturePaths.flat()).toContain("app/logo.png");
    expect(likelySecrets).toEqual([]);
  });

  it("names the missing page before capturing anything", async () => {
    const h = harness();
    page(h, { "app/style.css": "h1 { color: red }" });
    await expect(h.prepare()).rejects.toThrow(
      "dohc found no index.html or app.publish.json in app. Add one to publish this app.",
    );
    expect(h.capturePaths).toEqual([]);
  });

  it("names a file the page links but the folder cannot publish", async () => {
    const h = harness();
    page(h, {
      "app/index.html": '<!doctype html><img alt="Map" src="my%20map.png">',
      "app/my map.png": "png",
    });
    await expect(h.prepare()).rejects.toThrow(
      "app/index.html links my map.png. Rename it without spaces or symbols, then publish again.",
    );
  });

  it("includes every type the compiler accepts, and leaves out build configuration, tests, and installed packages", async () => {
    const h = harness();
    page(h, {
      "app/index.html": '<!doctype html><script type="module" src="main.ts"></script>',
      "app/main.ts": "import data from './data.json'; document.title = data.title;",
      "app/data.json": '{"title":"Trip"}',
      "app/main.test.ts": 'import { it } from "vitest"; it("works", () => {});',
      "app/main.spec.js": 'import fs from "node:fs"; console.log(fs);',
      "app/package.json": "{}",
      "app/tsconfig.json": "{}",
      "app/dohc.json": "{}",
      "app/node_modules/x/index.js": "",
      "app/.cache/x.js": "",
    });
    const { candidate } = await h.prepare();
    expect(h.capturePaths).toEqual([["app/index.html", "app/data.json", "app/main.ts"]]);
    expect(candidate.dependencies).toEqual(["app/data.json", "app/index.html", "app/main.ts"]);
  });

  it("leaves generated Collection types out of the app's sources", async () => {
    const h = harness();
    const types = 'export interface Tables { "expenses": { "id": string } }';
    page(h, {
      "app/index.html": '<!doctype html><script type="module" src="main.ts"></script>',
      "app/main.ts":
        'import type { Tables } from "../.dohc/types/expenses"; const row: Tables["expenses"] = { id: "a" }; document.title = row.id;',
      ".dohc/types/expenses.d.ts": types,
      "app/.dohc/types/expenses.d.ts": types,
    });
    const { candidate } = await h.prepare();
    expect(h.capturePaths).toEqual([["app/index.html", "app/main.ts"]]);
    expect(candidate.dependencies).toEqual(["app/index.html", "app/main.ts"]);
  });

  it("names a linked file of a type the compiler does not take", async () => {
    const h = harness();
    page(h, {
      "app/index.html": '<!doctype html><script type="module" src="main.ts"></script>',
      "app/main.ts": "import './notes.yaml';",
      "app/notes.yaml": "a: 1",
    });
    await expect(h.prepare()).rejects.toThrow(
      "app/main.ts imports ./notes.yaml. Published apps can include only JavaScript, TypeScript, JSON, CSS, images, and WOFF2 fonts, not .yaml.",
    );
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

  it("refuses a waiting Collection descriptor before reading its stale address", async () => {
    const resolve = vi.fn(async () => approved);
    const h = harness(resolve);
    h.sources.set(
      "private/dataset.json",
      JSON.stringify({ ...approved.definition, name: "Waiting Collection" }),
    );
    h.setDeclaration(declaration);
    h.hooks.deferredWrites.push("private/dataset.json");
    await expect(h.prepare()).rejects.toThrow("private/dataset.json");
    expect(h.capturePaths.flat()).not.toContain("private/dataset.json");
    expect(resolve).not.toHaveBeenCalled();
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("reads a Collection app's source revision without reading the Collection", async () => {
    const h = harness();
    h.setDeclaration(declaration);
    const source = await readLocalAppSource(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        deferredWrites: h.hooks.deferredWrites,
      },
    );
    expect(source.sourcePaths.length).toBeGreaterThan(0);
    expect(h.capturePaths.flat()).not.toContain("private/dataset.json");
  });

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

  it("does not accept link read approval from app source", async () => {
    const revision = structuredClone(approved);
    revision.definition.operations[1]!.access = "helper";
    const h = harness(async () => revision);
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration({
      ...declaration,
      dataset: {
        ...reference,
        operationIds: [id(5)],
        linkReads: [{ operationId: id(5), fieldIds: [id(3)] }],
      },
    });
    const { candidate } = await h.prepare();
    expect(candidate.capabilities[0]).not.toHaveProperty("linkReads");
  });

  it("does not treat a source declaration as dataset approval", async () => {
    const h = harness();
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration(declaration);
    await expect(h.prepare()).rejects.toThrow(/Collection is unavailable/);
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("reports a moved manifest binding until its dataset.json address is updated", async () => {
    const resolve = vi.fn(async () => approved);
    const h = harness(resolve);
    h.sources.set("moved/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration(declaration);
    await expect(h.prepare()).rejects.toThrow("Collection reference broken: private/dataset.json");
    expect(resolve).not.toHaveBeenCalled();
    h.setDeclaration({
      ...declaration,
      dataset: { ...reference, datasetPath: "moved/dataset.json" },
    });
    expect((await h.prepare()).candidate.capabilities[0]).toMatchObject({
      datasetId: approved.datasetId,
    });
  });

  it.each(["stale", "unknown", "source", "operations", "backend"])(
    "refuses %s dataset bindings before compilation",
    async (kind) => {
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
      if (["source", "operations", "backend"].includes(kind))
        expect(resolve).not.toHaveBeenCalled();
    },
  );

  it("honors cancellation after catalog resolution", async () => {
    const h = harness(async () => {
      h.controller.abort();
      return approved;
    });
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration(declaration);
    await expect(h.prepare()).rejects.toMatchObject({ name: "AbortError" });
    expect(h.compile).not.toHaveBeenCalled();
  });

  it("auto-discovers inputs, excludes co-located Collection files, and auto-pins named operations", async () => {
    const resolve = vi.fn(async () => approved);
    const h = harness(resolve);
    h.sources.clear();
    h.sources.set("app/main.tsx", 'import { helper } from "./helper"; console.log(helper);');
    h.sources.set("app/helper.ts", "export const helper = 1;");
    h.sources.set("app/src/changes/view.tsx", "export const View = () => null;");
    h.sources.set("app/style.css", "body { margin: 0; }");
    // Co-located Collection files and nested Collection subfolder must stay out of browser app inputs.
    h.sources.set(
      "app/dataset.json",
      JSON.stringify({
        formatVersion: 2,
        datasetId: approved.datasetId,
        name: "Events",
        schemaPath: "schema.sql",
        operationsPath: "backend.ts",
        tables: [
          { sqlName: "events", primaryKey: "id", fields: [{ sqlColumn: "id", type: "text" }] },
        ],
        operations: [{ name: "submit", table: "events", kind: "create", fields: ["id"] }],
      }),
    );
    h.sources.set("app/schema.sql", "CREATE TABLE events (id TEXT PRIMARY KEY);");
    h.sources.set("app/backend.ts", "export const operations = {};");
    h.sources.set("app/changes/c1.json", "{}");
    h.sources.set("app/revisions/1/schema.sql", "SELECT 1;");
    h.sources.set("app/nested-col/dataset.json", "{}");
    h.sources.set("app/nested-col/operations.js", "export const operations = {};");
    h.sources.set("app/automations.yaml", "automations: []");
    h.sources.set("app/spectator.tsx", "export const Spectator = () => null;");
    h.sources.set("app/helper.test.ts", 'import { expect } from "vitest"; expect(1).toBe(1);');
    h.sources.set("app/main.test.tsx", 'import fs from "node:fs"; console.log(fs);');
    h.sources.set("app/src/view.spec.ts", 'import { it } from "vitest"; it("ok", () => {});');
    h.sources.set("app/fixtures.test.json", '{"mock":true}');
    h.sources.set(
      "app/Upper.Test.TS",
      'import { describe } from "vitest"; describe("x", () => {});',
    );

    h.setDeclaration({
      version: 1,
      entryPath: "main.tsx",
      dataset: {
        kind: "dataset",
        datasetPath: "app/dataset.json",
        operations: ["submit"],
      },
    });

    const localSource = await readLocalAppSource(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        deferredWrites: [],
      },
    );
    const { candidate } = await prepareLocalAppPublication(
      { workspaceId: "w", appRoot: "app", versionId: "main" },
      {
        adapter: h.adapter,
        signal: h.controller.signal,
        assertCurrent() {},
        compile: h.compile,
        deferredWrites: [],
        resolveDatasetRevision: resolve,
      },
    );

    expect(localSource.sourcePaths.sort()).toEqual([
      "app/app.publish.json",
      "app/helper.ts",
      "app/main.tsx",
      "app/spectator.tsx",
      "app/src/changes/view.tsx",
      "app/style.css",
    ]);
    expect(candidate.sourceRevision).toBe(localSource.sourceRevision);
    expect(resolve).toHaveBeenCalledWith({ datasetId: approved.datasetId });
    expect(candidate.capabilities).toEqual([
      {
        ...binding,
        name: approved.definition.name,
        operations: [{ operationId: id(4), name: "submit", access: "link", readOnly: false }],
      },
    ]);
  });

  it("refuses unknown operation names before compiling", async () => {
    const h = harness(async () => approved);
    h.sources.set("private/dataset.json", JSON.stringify(approved.definition));
    h.setDeclaration({
      version: 1,
      entryPath: "main.ts",
      dataset: {
        kind: "dataset",
        datasetPath: "private/dataset.json",
        operations: ["nonexistentOp"],
      },
    });
    await expect(h.prepare()).rejects.toThrow(/has no operation named "nonexistentOp"/);
    expect(h.compile).not.toHaveBeenCalled();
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

it.each(["会议", "Cafe\u0301"])(
  "publishes Unicode source names from disk without renaming %s",
  (root) => {
    const h = harness();
    h.sources.clear();
    h.sources.set(
      root + "/index.html",
      '<!doctype html><script src="' + encodeURIComponent("скрипт.js") + '"></script>',
    );
    h.sources.set(root + "/скрипт.js", 'document.title = "Ready";');
    return expect(h.prepare(root)).resolves.toMatchObject({
      candidate: { appRoot: root, entryPath: root + "/index.html" },
    });
  },
);

it("reports malformed app.publish.json on one line without disclosing input contents or spoofed offsets", () => {
  const secret = "SECRET_MANIFEST_TOKEN_999";
  const malformed = new TextEncoder().encode(`{\n  "token": "${secret}",\n  broken\n}`);
  let message = "";
  try {
    parseAppPublicationDeclaration(malformed, "app");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toMatch(
    /^app\/app\.publish\.json is not valid JSON \(at .+\)\. Check its syntax\.$/,
  );
  expect(message).not.toContain(secret);
  expect(message).not.toContain("\n");

  let spoofed = "";
  try {
    parseAppPublicationDeclaration(new TextEncoder().encode("position 8675309"), "app");
  } catch (error) {
    spoofed = error instanceof Error ? error.message : String(error);
  }
  expect(spoofed).toBe("app/app.publish.json is not valid JSON. Check its syntax.");
  expect(spoofed).not.toContain("8675309");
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

  it("shares the declared calls for the server to run", async () => {
    const h = harness();
    h.setDeclaration({ entryPath: "main.ts", inputs: ["main.ts"], packageMap: {}, external });
    const prepared = await h.prepare();
    expect(prepared.candidate.external?.map((operation) => operation.name)).toEqual([
      "events",
      "usage",
    ]);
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

  it("names the manifest when a call is not fixed", async () => {
    const h = harness();
    h.setDeclaration({
      entryPath: "main.ts",
      inputs: ["main.ts"],
      packageMap: {},
      external: { usage: { ...external.usage, url: "https://127.0.0.1/v1/usage" } },
    });
    await expect(local(h)).rejects.toThrow(
      'app/app.publish.json external: Operation "usage" host must be a lowercase public hostname.',
    );
  });

  it("keeps a call open to everyone who can open the app", async () => {
    const h = harness();
    h.setDeclaration({
      entryPath: "main.ts",
      inputs: ["main.ts"],
      packageMap: {},
      external: { usage: { ...external.usage, access: "viewers" } },
    });
    expect((await local(h)).candidate.external?.[0]?.access).toBe("viewers");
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

  it("binds the request into what the owner approves", async () => {
    const h = harness();
    h.setDeclaration({ ...declaration, workSummary: true });
    expect((await local(h)).candidate.workSummary).toBe(true);
  });

  it.each([false, "yes", 1])("refuses %j", async (value) => {
    const h = harness();
    h.setDeclaration({ ...declaration, workSummary: value });
    await expect(local(h)).rejects.toThrow("app/app.publish.json workSummary must be true.");
  });

  it("refuses a Personal app before compiling it", async () => {
    const h = harness();
    h.setDeclaration({ ...declaration, workSummary: true });
    await expect(local(h, true)).rejects.toThrow(
      "Personal apps can't read the daily work summary. Only the workspace's owner can approve that.",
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

  it.each([false, "yes", 1])("refuses %j", async (value) => {
    const h = harness();
    h.setDeclaration({ ...declaration, agent: value });
    await expect(local(h)).rejects.toThrow("app/app.publish.json agent must be true.");
  });

  it("refuses a Personal app before compiling it", async () => {
    const h = harness();
    h.setDeclaration({ ...declaration, agent: true });
    await expect(local(h, true)).rejects.toThrow(
      "Personal apps can't send messages to an agent. Only the workspace's owner can approve that.",
    );
    expect(h.compile).not.toHaveBeenCalled();
  });
});
