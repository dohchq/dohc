import { describe, expect, it } from "vitest";
import { sendLanding } from "./sendLanding";

describe("a direct message's send, once it settles", () => {
  it("clears and paints the conversation it was sent from while that one is on screen", () => {
    expect(sendLanding("conversation-a", "conversation-a", true)).toEqual({
      takeDraft: false,
      clear: true,
      paint: true,
    });
  });

  it("leaves another conversation's composer and history alone, taking only its own draft", () => {
    expect(sendLanding("conversation-a", "conversation-b", true)).toEqual({
      takeDraft: true,
      clear: false,
      paint: false,
    });
    // Two people not yet written to have no conversation ID: their keys still tell them apart.
    expect(sendLanding("pick:ws:member-a", "pick:ws:member-b", true)).toMatchObject({
      clear: false,
      paint: false,
    });
  });

  it("takes its draft when the screen closed while it sent", () => {
    expect(sendLanding("conversation-a", "conversation-a", false).takeDraft).toBe(true);
  });
});
