import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MANIFEST_SCHEMA,
  hashTree,
  launchPreview,
  previewArgs,
  previewEnvironment,
  previewPaths,
  verifyDelivery,
} from "./preview-launch.mjs";
import { checkSmoke, packagingEnvironment, parseArgs } from "./preview.mjs";

const sha = "a".repeat(40);
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dohc-preview-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function delivery(t, { smoke = "passed" } = {}) {
  const root = scratch(t);
  const app = join(root, "app");
  mkdirSync(join(app, "resources"), { recursive: true });
  writeFileSync(join(app, "dohc.exe"), "fake app");
  writeFileSync(join(app, "resources/app.asar"), "fake asar");
  const tree = await hashTree(app);
  const manifest = {
    schema: MANIFEST_SCHEMA,
    source: { commit: sha, pr: 7 },
    package: {
      directory: "app",
      executable: "dohc.exe",
      files: tree.files,
      treeSha256: tree.sha256,
    },
    smoke: { status: smoke, packageTreeSha256: tree.sha256 },
  };
  writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest));
  return { root, app, manifest };
}

test("the package tree hash names every file's path and bytes", async (t) => {
  const { app } = await delivery(t);
  const first = await hashTree(app);
  assert.deepEqual(await hashTree(app), first);
  writeFileSync(join(app, "dohc.exe"), "fake apq");
  assert.notEqual((await hashTree(app)).sha256, first.sha256);
});

for (const [name, tamper] of [
  ["a changed file", (app) => writeFileSync(join(app, "resources/app.asar"), "changed")],
  ["an added file", (app) => writeFileSync(join(app, "resources/extra.dll"), "")],
  ["a removed file", (app) => rmSync(join(app, "resources/app.asar"))],
]) {
  test(`the launcher refuses a package with ${name}`, async (t) => {
    const { root, app } = await delivery(t);
    await verifyDelivery(root);
    tamper(app);
    await assert.rejects(verifyDelivery(root), /differs from its manifest/u);
  });
}

test("the launcher refuses a package whose smoke did not pass", async (t) => {
  const { root } = await delivery(t, { smoke: "failed" });
  await assert.rejects(verifyDelivery(root), /smoke is failed/u);
});

test("the preview's environment separates the installed app's data and agent configuration files", () => {
  const paths = previewPaths("C:\\previews\\one");
  const env = previewEnvironment(
    {
      PATH: "bin",
      HOME: "C:\\Users\\me",
      USERPROFILE: "C:\\Users\\me",
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\me",
      DOHC_TEST_HOME: "x",
      DOHC_CANVAS_PREVIEW: "1",
      dohc_update_url: "https://example.com",
      CLAUDE_CONFIG_DIR: "c",
      CODEX_HOME: "c",
      XDG_CONFIG_HOME: "c",
      NODE_OPTIONS: "--inspect",
      ELECTRON_RUN_AS_NODE: "1",
    },
    paths,
    "http://127.0.0.1:9",
  );
  assert.deepEqual(env, {
    PATH: "bin",
    HOME: paths.home,
    USERPROFILE: paths.home,
    APPDATA: paths.appData,
    LOCALAPPDATA: paths.localAppData,
    DOHC_UPDATE_URL: "http://127.0.0.1:9",
  });
  assert.equal(
    previewEnvironment({}, paths, "http://127.0.0.1:9", "canvas-smoke").DOHC_CANVAS_PREVIEW,
    "1",
  );
  for (const path of [
    paths.home,
    paths.appData,
    paths.localAppData,
    paths.profile,
    ...paths.knownFolders,
  ])
    assert.ok(path.startsWith(paths.data));
  assert.deepEqual(previewArgs(paths), [
    `--user-data-dir=${paths.profile}`,
    "--dohc-isolated-test",
    "--enable-logging",
  ]);
});

// The fake app records what it received and asks the feed for an update, as
// the packaged updater does, then waits to be closed.

test("cancelling while the package is being checked never starts the app", async (t) => {
  const { root } = await delivery(t);
  const controller = new AbortController();
  let spawned = false;
  await assert.rejects(
    launchPreview(root, {
      signal: controller.signal,
      log: () => queueMicrotask(() => controller.abort()),
      spawnApp: () => {
        spawned = true;
        throw new Error("Unexpected app launch");
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(spawned, false);
  assert.equal(existsSync(previewPaths(root).session), false);
});

test("packaging never sees a signing identity, telemetry key or build override", () => {
  assert.deepEqual(
    packagingEnvironment({
      PATH: "bin",
      WIN_CSC_LINK: "x",
      CSC_LINK: "x",
      csc_key_password: "x",
      APPLE_ID: "x",
      DOHC_POSTHOG_KEY: "x",
      VITE_FLAG: "x",
      NODE_OPTIONS: "x",
      NODE_ENV: "development",
    }),
    { PATH: "bin", CSC_IDENTITY_AUTO_DISCOVERY: "false" },
  );
});

test("a fixed preview uses the regular desktop unless the caller asks for a canvas", () => {
  const args = ["--commit", sha, "--base", "main"];
  assert.equal(parseArgs(args).scenario, "full");
  assert.equal(parseArgs([...args, "--shell", "canvas"]).scenario, "canvas-smoke");
  assert.throws(() => parseArgs([...args, "--shell", "other"]), /--shell/u);
});

test("a smoke passes only when it completed against the package's own files", () => {
  const critical = { executable: "e", asar: "a", engine: "n" };
  const result = {
    status: "complete",
    binarySha256: "e",
    asarSha256: "a",
    engineSha256: "n",
    settings: { scenario: "full" },
    runs: [{ restartHasSavedInput: true }],
  };
  checkSmoke(result, critical);
  checkSmoke({ ...result, settings: { scenario: "canvas-smoke" } }, critical, "canvas-smoke");
  assert.throws(() => checkSmoke(result, critical, "canvas-smoke"), /canvas-smoke/u);
  assert.throws(() => checkSmoke({ ...result, runs: [{}] }, critical), /restart/u);
  assert.throws(() => checkSmoke({ ...result, status: "failed" }, critical), /status is failed/u);
  assert.throws(() => checkSmoke({ ...result, engineSha256: "other" }, critical), /engineSha256/u);
  assert.throws(() => checkSmoke(null, critical), /status is missing/u);
});
