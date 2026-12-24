import { parentPort } from "node:worker_threads";
import { listFiles } from "./workspaceFiles";
import type { FilesRequest } from "./workspaceFilesWorker";

const port = parentPort;
if (!port) throw new Error("Workspace file reader requires a parent port.");
port.on("message", async ({ id, request }: { id: number; request: FilesRequest }) => {
  try {
    port.postMessage({ id, result: await listFiles(request.rootPath, request.scope) });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
