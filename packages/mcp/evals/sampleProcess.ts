import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";

export async function collectSample(
  child: ChildProcessByStdio<null, Readable, Readable>,
  timeoutMs: number,
) {
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // Windows does not end a process's children with it, and the MCP server is one.
    if (process.platform === "win32" && child.pid !== undefined)
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
    else child.kill("SIGKILL");
  }, timeoutMs);
  const spawnError = await new Promise<Error | undefined>((resolve) => {
    child.once("error", resolve);
    child.once("close", () => resolve(undefined));
  });
  clearTimeout(timer);

  return { stdout, stderr, timedOut, spawnError };
}
