import { z } from "zod";
import { UPDATE_RESTART_ANSWER_MS, UpdateStateEvent } from "./desktopUpdate";
import type { SocketAdmission, WriteFamily } from "./writeDeclaration";

const admission: SocketAdmission = {
  receivedShare: "owner",
  readOnlyWorkspace: "handler-decides",
  run: "never-a-run",
  paths: "none",
};
const ipc = {
  none: "The title bar's update button keeps its own device row, because a declared row runs in a workspace.",
};
const REASON =
  "Only the device owner's own agents update dohc, so shared profiles omit it. The socket refuses a shared view, a received share's folder, and automation-chained agent runs.";
const RESTART_REASON =
  "Only the device owner's own agents restart dohc into an update, so shared profiles omit it. The socket refuses a shared view, a received share's folder, a request from a dohc agent run, and any request while an agent run is active.";
const NOT_SHARED = "Updates the dohc app on this computer. Shared profiles do not offer this tool.";
const refused = z
  .object({ ok: z.literal(false), reason: z.string().min(1), state: UpdateStateEvent.optional() })
  .strict();

export const UPDATE_WRITE_DECLARATIONS = {
  updateCheck: {
    access: "write",
    capabilityId: "device.update.check",
    ipc,
    socket: {
      verb: "updateCheck",
      wait: 90_000,
      input: z.object({}).strict(),
      result: z.union([
        z.object({ ok: z.literal(true), checked: z.boolean(), state: UpdateStateEvent }).strict(),
        refused,
      ]),
      admission,
    },
    cli: {
      command: ["update", "check"],
      summary: "Check for a dohc update, as the title bar's update button does.",
      operands: "",
      notes: [
        "Prints this dohc's version and channel, and the update it found. While a check or download is running, it prints how far it got without checking again.",
      ],
      example: [],
    },
    mcp: {
      tool: "dohc_check_for_update",
      description:
        "Check for a dohc desktop update, as the title bar's update button does. `state` names this dohc's `currentVersion` and `channel`, the `status`, the update's `version`, and a download's `percent`. `checked` is false when dohc did not ask the feed, because a check or download is already running, an update is ready, or this build does not update itself; `state` still says where it is. Call it again to follow a download, only while `status` is `downloading`. Owner only.",
      levels: ["owner"],
      hints: "add-server",
      group: "app-updates",
      notShared: NOT_SHARED,
      reason: REASON,
    },
  },
  updateDownload: {
    access: "write",
    capabilityId: "device.update.download",
    ipc,
    socket: {
      verb: "updateDownload",
      input: z.object({}).strict(),
      result: z.union([
        z.object({ ok: z.literal(true), state: UpdateStateEvent }).strict(),
        refused,
      ]),
      admission,
    },
    cli: {
      command: ["update", "download"],
      summary: "Download the dohc update the last check found.",
      operands: "",
      notes: [
        "It starts the download and returns. Run dohc update check to follow it, then dohc update restart once it is ready.",
      ],
      example: [],
    },
    mcp: {
      tool: "dohc_download_update",
      description:
        "Start downloading the dohc desktop update the last check found, as the update button's Download does. It returns once the download starts; follow it with dohc_check_for_update until `status` is `ready`. Refused when no update is available. Owner only.",
      levels: ["owner"],
      hints: "add-server",
      group: "app-updates",
      notShared: NOT_SHARED,
      reason: REASON,
    },
  },
  updateRestart: {
    access: "write",
    capabilityId: "device.update.install",
    ipc,
    socket: {
      verb: "updateRestart",
      wait: UPDATE_RESTART_ANSWER_MS + 30_000,
      input: z.object({}).strict(),
      result: z.union([
        z.object({ ok: z.literal(true), state: UpdateStateEvent }).strict(),
        refused.extend({ cancelled: z.boolean().optional() }).strict(),
      ]),
      admission,
    },
    cli: {
      command: ["update", "restart"],
      summary: "Restart dohc into the downloaded update, as the update button's Restart does.",
      operands: "",
      notes: [
        "Every dohc window must agree first. A window with unsaved work asks its person, who can go back; dohc then stays open and this prints why. A window can still keep dohc open while it closes, so if dohc answers afterwards, it did not restart.",
        "It waits up to 45 seconds for that answer.",
      ],
      example: [],
    },
    mcp: {
      tool: "dohc_restart_to_update",
      description:
        "Restart dohc into the downloaded desktop update, as the update button's Restart does. Every dohc window must agree first, so unsaved work is never lost: a window with unsaved work asks its person, and `cancelled` is true when a window kept dohc open. It waits up to 45 seconds for that answer, then says dohc is still waiting. Refused unless `status` is `ready`. On success dohc quits and opens the new version, and this MCP server's connection to it ends. A window can still keep dohc open while it closes, so if dohc answers afterwards, it did not restart. Owner only.",
      levels: ["owner"],
      hints: "change",
      group: "app-updates",
      notShared: NOT_SHARED,
      reason: RESTART_REASON,
    },
  },
} as const satisfies WriteFamily;
