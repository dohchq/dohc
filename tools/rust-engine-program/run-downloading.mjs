import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Runs a Cargo tool that downloads its own advisory database and has no time limit for it.
 * A normal run takes seconds, but one stalled download held a gate for 12 minutes. Only a run
 * that times out starts again; any other result is the tool's own answer.
 */
export function runDownloading(command, args, { cwd, timeoutMs = 90_000, attempts = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    // A stopped cargo-deny leaves its database locked, so another try gets an empty Cargo home.
    const home = attempt > 1 ? mkdtempSync(join(tmpdir(), "dohc-cargo-home-")) : null;
    try {
      const result = spawnSync(command, args, {
        cwd,
        env: home ? { ...process.env, CARGO_HOME: home } : process.env,
        stdio: "inherit",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      });
      if (result.error?.code !== "ETIMEDOUT" || attempt === attempts) return result;
      console.warn(
        `  ${command} ${args.join(" ")} did not finish in ${timeoutMs / 1000} s — trying again (${attempt + 1} of ${attempts}).`,
      );
    } finally {
      if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
