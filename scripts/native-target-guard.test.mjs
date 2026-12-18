import assert from "node:assert/strict";
import test from "node:test";
import { verifyNativeTarget } from "../tools/rust-engine-program/native-target.mjs";

/** One `--print cfg` block, as rustc emits it per target. */
function cfgBlock({ arch = "x86_64", os = "windows", env = "msvc" } = {}) {
  return [
    "debug_assertions",
    `target_arch="${arch}"`,
    'target_endian="little"',
    `target_env="${env}"`,
    `target_os="${os}"`,
    'target_pointer_width="64"',
  ].join("\n");
}

const probeOf =
  (stdout, over = {}) =>
  () => ({ status: 0, stdout, ...over });
const windowsHost = { nodeArch: "x64", nodePlatform: "win32" };

test("one host target passes and reports the cfg rustc gave", () => {
  const result = verifyNativeTarget({
    ...windowsHost,
    runProbe: probeOf(cfgBlock()),
  });
  assert.equal(result.ok, true);
  assert.equal(result.cfg, "x86_64/windows/msvc");
});

test("a cross-compiled target fails and names host, observation, and the fix", () => {
  const result = verifyNativeTarget({
    ...windowsHost,
    runProbe: probeOf(cfgBlock({ os: "linux", env: "gnu" })),
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /cargo compiled for x86_64\/linux/);
  assert.match(result.reason, /not the host's x86_64\/windows/);
  assert.match(result.reason, /CARGO_BUILD_TARGET/);
});

test("a host with no rustc name fails closed instead of skipping the check", () => {
  let probed = false;
  const result = verifyNativeTarget({
    nodeArch: "mips",
    nodePlatform: "haiku",
    runProbe: () => {
      probed = true;
      return { status: 0, stdout: cfgBlock() };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(probed, false, "an unmappable host must not be probed at all");
  assert.match(result.reason, /no rustc arch\/os name is known/);
  assert.match(result.reason, /haiku\/mips/);
});
