import { spawn } from "node:child_process";
import type { AppRuntimeLauncher } from "./protocol.js";

export const nodeLauncher: AppRuntimeLauncher = (options) => {
  if (process.versions.electron)
    throw new Error("Electron must configure an app runtime utility-process launcher.");
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--max-old-space-size=96", options.entryPath],
    {
      env: options.env,
      cwd: options.cwd,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced",
      windowsHide: true,
    },
  );
  child.on("message", options.onMessage);
  child.on("error", options.onError);
  child.on("close", options.onExit);
  return {
    postMessage(message) {
      child.send(message as object, (error) => {
        if (error) options.onError(error);
      });
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
};
