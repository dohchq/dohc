import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../scripts/verification/process.mjs";

/**
 * Runs a Cargo tool that downloads its own advisory database, with a time limit and more tries.
 * A normal run takes seconds, but one stalled download held a gate for 12 minutes. Only a run
 * that times out starts again; any other result is the tool's own answer.
 */
export async function runDownloading(
  command,
  args,
  { cwd, timeoutMs = 90_000, attempts = 3, execute = run } = {},
) {
  // Git's own limit would end a slow download as an ordinary failure, which never starts again.
  const { GIT_HTTP_LOW_SPEED_LIMIT: _, GIT_HTTP_LOW_SPEED_TIME: __, ...env } = process.env;
  for (let attempt = 1; ; attempt++) {
    // A stopped cargo-deny can leave its database locked, so another try gets an empty Cargo home.
    const home = attempt > 1 ? mkdtempSync(join(tmpdir(), "dohc-cargo-home-")) : null;
    try {
      // Stops everything the tool started, such as the git that cargo-deny downloads with.
      await execute(command, args, {
        cwd,
        env: home ? { ...env, CARGO_HOME: home } : env,
        timeoutMs,
      });
      return { status: 0 };
    } catch (error) {
      if (!error.timedOut || attempt === attempts)
        return { status: error.exitCode, error: error.commandExitFailure ? undefined : error };
      console.warn(
        `  ${command} ${args.join(" ")} did not finish in ${timeoutMs / 1000} s — trying again (${attempt + 1} of ${attempts}).`,
      );
    } finally {
      if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
