import { describe, expect, it } from "vitest";
import { stopAndRestoreRecoveryOperations } from "./bridgeContract";
import { chatOperations } from "./chatOperations";
import { CHANNELS } from "./channels";
import { datasetOperations } from "./datasetOperations";
import {
  ipcWireError,
  isStoppedWorkspaceCall,
  isStoppedWorkspaceRead,
  readError,
} from "./errorWords";
import { stoppedWorkspaceCall } from "./stoppedWorkspaceCalls";

const INACTIVE = "This workspace is no longer open in this window.";

// What the renderer receives: Electron sends a rejected handler's error as its string.
function received(channel: string, payload: unknown, error: Error, stopped: string | null): Error {
  const sent = ipcWireError(
    error,
    stoppedWorkspaceCall(channel, payload, () => stopped),
  );
  return new Error(`Error invoking remote method '${channel}': ${String(sent)}`);
}

describe("a call on the workspace its window has stopped", () => {
  it("marks a failed read so the window drops it, with its words unchanged", () => {
    for (const [channel, payload] of [
      [chatOperations.listChatMessages.channel, { workspaceId: "w1" }],
      [stopAndRestoreRecoveryOperations.pendingStopAndRestores.channel, { workspaceId: "w1" }],
      [CHANNELS.cloudStatus, { workspaceId: "w1" }],
      [CHANNELS.listCollections, { workspaceId: "w1" }],
      [datasetOperations.dataset.channel, { workspaceId: "w1", action: "list", limit: 50 }],
    ] as const) {
      const error = received(channel, payload, new Error(INACTIVE), "w1");
      expect(isStoppedWorkspaceRead(error), channel).toBe(true);
      expect(isStoppedWorkspaceCall(error)).toBe(true);
      expect(readError(error).words).toBe(readError(new Error(INACTIVE)).words);
    }
  });
});
