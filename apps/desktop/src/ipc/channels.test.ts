import { describe, expect, it } from "vitest";
import * as contract from "./bridgeContract";
import { CHANNELS } from "./channels";

function operationChannels(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  const rows = Object.values(value);
  const isTable =
    rows.length > 0 &&
    rows.every(
      (row) =>
        typeof row === "object" &&
        row !== null &&
        "channel" in row &&
        typeof row.channel === "string" &&
        "payload" in row,
    );
  return isTable ? rows.map((row: { channel: string }) => row.channel) : [];
}

describe("IPC channel names", () => {
  // ipcMain.handle throws on a second handler for one channel, which would stop
  // main at startup. Every operation table the contract exports is included.
  it("names each channel once across CHANNELS and every operation table", () => {
    const tableChannels = Object.values(contract).flatMap(operationChannels);
    expect(tableChannels).toEqual(
      expect.arrayContaining([
        contract.workspaceVersionOperations.listWorkspaceVersions.channel,
        contract.workspaceSearchOperations.searchWorkspace.channel,
      ]),
    );
    const all = [...Object.values(CHANNELS), ...tableChannels];
    const duplicates = all.filter((channel, index) => all.indexOf(channel) !== index);
    expect(duplicates).toEqual([]);
  });
});
