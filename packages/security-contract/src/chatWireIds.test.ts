import { describe, expect, it } from "vitest";
import {
  AGENT_CHANNEL_WIRE_ID,
  agentChannelWireId,
  agentIdForChannelWireId,
  isWorkspaceGroup,
} from "./chatWireIds";

describe("agentChannelWireId", () => {
  it.each(["terminal"])("names the chat of %s", (agentId) => {
    expect(agentIdForChannelWireId(agentChannelWireId(agentId))).toBe(agentId);
  });
});

describe("isWorkspaceGroup", () => {
  it("names an ordinary channel a Group", () => {
    expect(isWorkspaceGroup("wire-team", "channel")).toBe(true);
  });

  it.each([
    [`${AGENT_CHANNEL_WIRE_ID}_Not-An-Agent`, "channel"],
    ["wire-team", "dm"],
  ])("never names %s with kind %s a Group", (wireId, kind) => {
    expect(isWorkspaceGroup(wireId, kind)).toBe(false);
  });
});
