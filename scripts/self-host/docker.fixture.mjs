import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

export function dockerRunner(defaults) {
  return (args, { allowFailure = false, timeout = defaults.timeout, snapshotKey } = {}) => {
    const result = spawnSync("docker", args, {
      ...defaults,
      encoding: "utf8",
      windowsHide: true,
      timeout,
      env: snapshotKey ? { ...process.env, DOHC_SNAPSHOT_KEY: snapshotKey } : process.env,
    });
    if (!allowFailure) {
      assert.ifError(result.error);
      assert.equal(result.status, 0, `docker ${args.slice(0, 2).join(" ")}: ${result.stderr}`);
    }
    return result;
  };
}
