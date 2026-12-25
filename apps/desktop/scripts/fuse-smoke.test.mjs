import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertReleaseFuses } from "./fuse-smoke.mjs";

const require = createRequire(import.meta.url);
const { FuseState, FuseVersion, FuseV1Options } = require("@electron/fuses");
const configured = require("js-yaml").load(
  readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8"),
).electronFuses;
const actual = {
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: FuseState.DISABLE,
  [FuseV1Options.EnableCookieEncryption]: FuseState.ENABLE,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.DISABLE,
  [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FuseState.ENABLE,
  [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.ENABLE,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: FuseState.ENABLE,
};

test("packaged fuse verification accepts the configured release wire", () => {
  assert.doesNotThrow(() => assertReleaseFuses(actual, configured));
});
