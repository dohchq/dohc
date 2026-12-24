import assert from "node:assert/strict";
import test from "node:test";
import { previewArgs, previewEnvironment, previewPaths } from "./preview-launch.mjs";
import { packagingEnvironment } from "./preview.mjs";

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
