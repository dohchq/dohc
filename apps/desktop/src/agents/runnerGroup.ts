import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

// Reads the run's process group, then waits for the pipe to close. Only dohc
// holds the other end, so it closes when dohc ends, also when dohc is killed.
const WATCH_GROUP = `trap '' HUP INT TERM; IFS= read -r group || exit 0; read -r _; kill -9 "-$group"`;

function startWatcher(reportError: (error: unknown) => void): ChildProcess | null {
  try {
    const watcher = spawn("/bin/sh", ["-c", WATCH_GROUP], {
      cwd: "/",
      env: {},
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    watcher.on("error", reportError);
    // Killing a program that didn't start can signal another process.
    if (watcher.pid === undefined) return null;
    watcher.stdin?.on("error", () => undefined);
    return watcher;
  } catch (error) {
    reportError(error);
    return null;
  }
}

/**
 * Starts a run in its own process group on macOS and Linux, beside a small
 * watcher that ends the group when dohc ends. Windows does this with a job
 * (spawnOwnedRunner). A run still starts when its watcher can't.
 */
export function spawnRunnerGroup(
  command: string,
  args: string[],
  options: SpawnOptions,
  reportError: (error: unknown) => void,
): ChildProcess {
  const watcher = startWatcher(reportError);
  let child: ChildProcess;
  try {
    child = spawn(command, args, { ...options, detached: true });
  } catch (error) {
    watcher?.kill("SIGKILL");
    throw error;
  }
  if (child.pid === undefined) {
    watcher?.kill("SIGKILL");
    return child;
  }
  watcher?.stdin?.write(`${child.pid}\n`);
  // Once the run has exited its number can belong to another process.
  child.once("exit", () => watcher?.kill("SIGKILL"));
  return child;
}
