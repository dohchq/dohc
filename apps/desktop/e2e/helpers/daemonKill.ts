import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Hard-kills a pid the way a crash or `taskkill /F` would: no graceful exit. */
export async function hardKillPid(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await execFileAsync("taskkill.exe", ["/PID", String(pid), "/F"], {
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}
