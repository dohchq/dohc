import { app } from "electron";
import { release as osRelease, type as osType } from "node:os";
import { resolveUpdateChannel } from "../updates/electronUpdater";
import { crashReportRoot } from "./crashReport";

export const crashFacts = () => ({
  atMs: Date.now(),
  version: app.getVersion(),
  channel: resolveUpdateChannel(app.getVersion()),
  packaged: app.isPackaged,
  system: `${osType()} ${osRelease()}`,
  arch: process.arch,
  electron: process.versions.electron ?? "unknown",
  uptimeSeconds: Math.round(process.uptime()),
});
export const codeRoots = [
  crashReportRoot({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
  }),
];
