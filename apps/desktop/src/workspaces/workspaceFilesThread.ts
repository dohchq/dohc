import { parentPort } from "node:worker_threads";
import { listFiles } from "./workspaceFiles";
import type { FilesRequest } from "./workspaceFilesWorker";

const port = parentPort;
if (!port) throw new Error("Workspace file reader requires a parent port.");
port.on("message", async (request: FilesRequest) => {
  try {
    const result = await listFiles(request.rootPath, request.scope, request.skipShareProjection);
    port.postMessage({ result });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
});
