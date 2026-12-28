import { realpathSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { checkWorkers } from "../../scripts/verification/heavy-check.mjs";
import { desktopTestFiles } from "./vitest.projects.ts";

// macOS $TMPDIR is a link into /private. Tests that make folders under
// os.tmpdir() must hold the path that code resolving links sees.
if (process.platform !== "win32") process.env.TMPDIR = realpathSync(tmpdir());

// At most 8 concurrent workers. Fifteen of these suites open their own temp
// `.dohc/engine/engine.db`, and past roughly eight the filesystem is the
// constraint rather than the CPU, so a bigger machine must not buy more
// contention.
const WORKER_CAP = Math.min(8, Math.max(2, Math.floor(availableParallelism() / 4)));
const require = createRequire(import.meta.url);
const PURE_INSPECTOR_TEST = "src/renderer/FileInspector.test.tsx";
const SHARED_WORKER_SETUP = "./src/testSharedWorkerSetup.ts";
const tests = desktopTestFiles(dirname(fileURLToPath(import.meta.url)), {
  exclude: [PURE_INSPECTOR_TEST],
  // vitest.projects.ts chooses most isolated files from their source. These
  // files need their own worker for a reason their source does not show.
  isolated: [
    // Update failures stay quiet across workspace remounts for this window.
    // These tests spend that module state with their own failure IDs.
    "src/renderer/UpdateButton.test.tsx",
    // Every light in the window shares one rhythm, which outlives the light
    // that started it. Another file's light would leave it part way through.
    "src/renderer/canvas/widgetLight.test.tsx",
    // The relay's datasetTestFixture lives outside the desktop source scan.
    // Its cleanup hook registers only for the first file that imports it.
    "src/workspaces/ownerDatasetCopy.test.ts",
  ],
});
// A full verification run, the nightly included, sets this and gives every
// file a worker of its own, so a test that passes only after another file in
// its shared worker fails there.
const ISOLATE_ALL = process.env.DOHC_DESKTOP_TEST_ISOLATION === "all";
const EXAMPLE_TESTS = [
  "../../examples/lightbox/api.test.mts",
  "../../examples/hex-tactics/hex-tactics.test.mts",
  "../../examples/family-supper/supper.test.mts",
  "../../examples/little-shop/little-shop.test.mts",
  "../../examples/my-corner/shelf.test.mts",
  "../../examples/shortlist/shortlist.test.mts",
  "../../examples/shortlist/browser.test.mts",
  "../../examples/wayfarer/wayfarer.test.mts",
  "../../examples/wayfarer/browser.test.mts",
];

const common = {
  // Source-backed examples outside this package use the same React instance as their desktop tests.
  resolve: {
    alias: {
      react: dirname(require.resolve("react/package.json")),
      "react-dom": dirname(require.resolve("react-dom/package.json")),
      "dohc/app": resolve(import.meta.dirname, "../../packages/app-kit/src/app.tsx"),
      "dohc/ui": resolve(import.meta.dirname, "../../packages/app-kit/src/ui.tsx"),
      "dohc/charts": resolve(import.meta.dirname, "../../packages/app-kit/src/charts.tsx"),
      "dohc/icons": resolve(import.meta.dirname, "../../packages/app-kit/src/icons.ts"),
      "dohc/money": resolve(import.meta.dirname, "../../packages/app-kit/src/money.ts"),
      "dohc/csv": resolve(import.meta.dirname, "../../packages/app-kit/src/csv.ts"),
    },
  },
  test: {
    css: { include: [/[?&]raw(?:&|$)/] },
    // Node cannot load Excalidraw itself: it takes named exports from a CommonJS package that doesn't declare them.
    server: { deps: { inline: ["@excalidraw/excalidraw"] } },
    testTimeout: 30_000,
    // expect.poll's own default is 1 s; waits get the same 10 s as vitest.setup.ts.
    expect: { poll: { timeout: 10_000 } },
    // node >= 25 ships a default-on WebStorage whose localStorage global is
    // created without a backing file in the workers ("--localstorage-file was
    // provided without a valid path") and shadows jsdom's real Storage, so
    // renderer tests using localStorage fail. Disable node's
    // copy in the test workers; jsdom's localStorage takes over.
    execArgv: ["--no-experimental-webstorage"],
  },
};

const desktop = {
  ...common.test,
  // Renderer hit testing and waits, plus scratch-directory cleanup.
  setupFiles: ["./vitest.setup.ts", "./src/testSetup.ts"],
  globalSetup: ["./src/testGlobalSetup.ts"],
};

// e2e/ runs under Playwright (playwright.config.ts), never vitest.
export default defineConfig({
  ...common,
  test: {
    ...common.test,
    // Keep the cap global so --maxWorkers also controls each inline project.
    maxWorkers: await checkWorkers(WORKER_CAP, { outside: EXAMPLE_TESTS }),
    projects: [
      {
        ...common,
        test: {
          ...desktop,
          name: "desktop",
          include: ISOLATE_ALL
            ? [...tests.isolated, ...tests.sharedDom, ...tests.sharedNode, ...EXAMPLE_TESTS]
            : [...tests.isolated, ...EXAMPLE_TESTS],
        },
      },
      // Files in a shared project run one after another in the same worker.
      // Each file starts from the worker's baseline: its environment
      // variables, globals, and real timers, and in jsdom an empty document,
      // empty storage, and its DOM prototypes.
      ...(ISOLATE_ALL
        ? []
        : [
            {
              ...common,
              test: {
                ...desktop,
                name: "desktop-shared-dom",
                include: tests.sharedDom,
                isolate: false,
                setupFiles: [
                  ...desktop.setupFiles,
                  SHARED_WORKER_SETUP,
                  "./src/testSharedDomSetup.ts",
                ],
              },
            },
            {
              ...common,
              test: {
                ...desktop,
                name: "desktop-shared-node",
                include: tests.sharedNode,
                isolate: false,
                setupFiles: [...desktop.setupFiles, SHARED_WORKER_SETUP],
              },
            },
          ]),
      {
        ...common,
        test: {
          ...common.test,
          name: "file-inspector-helpers",
          include: [PURE_INSPECTOR_TEST],
          environment: "node",
        },
      },
    ],
  },
});
