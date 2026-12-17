import { DECLARATION_FAMILIES } from "@dohc/workspace-contracts/all-declarations";
import { WRITE_DECLARATION_FAMILIES } from "@dohc/workspace-contracts/all-write-declarations";
import type { OperationFamily } from "@dohc/workspace-contracts/operation-declaration";
import type { WriteFamily } from "@dohc/workspace-contracts/write-declaration";
import { describe, expect, it, vi } from "vitest";
import { accessOperations } from "./accessOperations";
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
import { heldChangeOperations } from "./heldChangeOperations";
import { relayShareOperations } from "./shareOperations";
import { statusStopsWorkspace, stoppedWorkspaceCall } from "./stoppedWorkspaceCalls";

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

  it("drops every declared read and no declared write", () => {
    const stopped = () => "w1";
    const reads = [
      ...Object.values<OperationFamily>(DECLARATION_FAMILIES).flatMap((family) =>
        Object.values(family).flatMap(({ ipc }) => ("none" in ipc ? [] : [ipc.channel])),
      ),
      heldChangeOperations.readHeldChange.channel,
      accessOperations.listSharingAccess.channel,
      relayShareOperations.listRelayShareLinks.channel,
    ];
    for (const channel of reads)
      expect(stoppedWorkspaceCall(channel, { workspaceId: "w1" }, stopped), channel).toBe("read");
    for (const family of Object.values<WriteFamily>(WRITE_DECLARATION_FAMILIES))
      for (const { ipc } of Object.values(family))
        if (!("none" in ipc))
          expect(stoppedWorkspaceCall(ipc.channel, { workspaceId: "w1" }, stopped)).toBe("call");
  });

  it("leaves a failure alone unless its call names the stopped workspace", () => {
    const stopped = vi.fn(() => "w1");
    const channel = chatOperations.listChatMessages.channel;
    expect(stoppedWorkspaceCall(channel, { workspaceId: "w2" }, stopped)).toBeUndefined();
    expect(stoppedWorkspaceCall(channel, { workspaceId: "w1" }, () => null)).toBeUndefined();
    stopped.mockClear();
    expect(stoppedWorkspaceCall(channel, {}, stopped)).toBeUndefined();
    expect(stoppedWorkspaceCall(channel, undefined, stopped)).toBeUndefined();
    expect(stopped).not.toHaveBeenCalled();
    const failure = new Error(INACTIVE);
    expect(ipcWireError(failure, undefined)).toBe(failure);
  });
});

describe("statusStopsWorkspace", () => {
  it("stops a workspace whose folder is gone or can't be opened, and one whose store needs a newer dohc", () => {
    expect(statusStopsWorkspace({})).toBe(false);
    expect(statusStopsWorkspace({ workspaceFolderMissing: true })).toBe(true);
    expect(statusStopsWorkspace({ workspaceFolderUnreadable: true })).toBe(true);
    expect(statusStopsWorkspace({ engineStoreRefused: "migrated-by-newer-build" })).toBe(true);
    expect(statusStopsWorkspace({ engineStoreRefused: "state-corrupt" })).toBe(false);
    expect(statusStopsWorkspace({ engineStoreRefused: null })).toBe(false);
  });
});
