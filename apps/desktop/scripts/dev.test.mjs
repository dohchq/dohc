import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  desktopDevEnvironment,
  validateWorkspaceEngineBuild,
  workspaceEngineBuildEnvironment,
} from "./dev.mjs";

test("desktop dev launches Electron outside Node mode", () => {
  const source = {
    ELECTRON_RUN_AS_NODE: "1",
    electron_run_as_node: "1",
    KEEP_ME: "yes",
  };

  const environment = desktopDevEnvironment(source);

  assert.deepEqual(environment, { KEEP_ME: "yes" });
  assert.equal(source.ELECTRON_RUN_AS_NODE, "1");
});

test("desktop dev ignores inherited Cargo target settings", () => {
  const source = {
    CARGO_BUILD_TARGET: "x86_64-unknown-linux-gnu",
    cargo_target_dir: "elsewhere",
    KEEP_ME: "yes",
  };

  assert.deepEqual(workspaceEngineBuildEnvironment(source), { KEEP_ME: "yes" });
  assert.equal(source.CARGO_BUILD_TARGET, "x86_64-unknown-linux-gnu");
});

test("desktop dev verifies Cargo built the executable Electron loads", () => {
  const root = resolve("workspace", "dohc");
  const expected = join(root, "target", "debug", "dohc-workspace-engine.exe");
  const output = JSON.stringify({
    reason: "compiler-artifact",
    target: { kind: ["bin"], name: "dohc-workspace-engine" },
    executable: expected,
  });

  assert.equal(validateWorkspaceEngineBuild(output, root, "win32"), expected);
  assert.doesNotThrow(() =>
    validateWorkspaceEngineBuild(
      JSON.stringify({
        reason: "compiler-artifact",
        target: { kind: ["bin"], name: "dohc-workspace-engine" },
        executable: expected.toUpperCase(),
      }),
      root,
      "win32",
    ),
  );

  const redirected = join(
    root,
    "target",
    "x86_64-pc-windows-msvc",
    "debug",
    "dohc-workspace-engine.exe",
  );
  assert.throws(
    () =>
      validateWorkspaceEngineBuild(
        JSON.stringify({
          reason: "compiler-artifact",
          target: { kind: ["bin"], name: "dohc-workspace-engine" },
          executable: redirected,
        }),
        root,
        "win32",
      ),
    /Cargo target configuration.*Remove \[build\]\.target/,
  );
  assert.throws(() => validateWorkspaceEngineBuild("", root, "win32"), /did not report.*Expected/);
});
