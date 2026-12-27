import { describe, expect, it } from "vitest";
import { isReadableChatChannelRow, pathShareLanes } from "./relayShareLanes";

// Ending a share is only possible from the manager that lists it, so the
// split between the two managers has to be exhaustive for granted rows.
// These trace both managers over the same listing.

const pathRow = (shareId: string) => ({
  shareId,
  selector: { paths: ["docs"], versionId: null },
  access: "view",
  grantId: `grant-${shareId}`,
  generation: 1,
});
const chatRow = (shareId: string) => ({
  shareId,
  selector: { kind: "chat", channelWireId: "wire-1" },
  access: "read-write",
  grantId: `grant-${shareId}`,
  generation: 1,
});
// What the relay sends for a row it could not read: no selector, and the
// kind only when it survived.
const damagedChatRow = (shareId: string) => ({
  shareId,
  selector: null,
  access: "read-write",
  grantId: `grant-${shareId}`,
  generation: 1,
  damaged: true,
  selectorKind: "chat",
});
const damagedPathRow = (shareId: string) => ({
  shareId,
  selector: null,
  access: "view",
  grantId: `grant-${shareId}`,
  generation: 1,
  damaged: true,
});

describe("relay share lanes", () => {
  // The property the split owes: every granted row is listed by exactly one
  // manager, so none is left without a way to end it.
  it("leaves no granted row without a manager", () => {
    const granted = [pathRow("a"), chatRow("b"), damagedChatRow("c"), damagedPathRow("d")];
    const lanes = pathShareLanes({ granted });
    expect(lanes.granted.map((row) => row.shareId)).toEqual(["a", "c", "d"]);
    expect(granted.filter(isReadableChatChannelRow).map((row) => row.shareId)).toEqual(["b"]);
  });
});
