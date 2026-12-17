import { describe, expect, it } from "vitest";
import { invitationOutcome, nextInvitationList } from "./invitationOutcome";

describe("invitationOutcome", () => {
  it.each([
    // rowMounted, shares, chatsOn, waitedTooLong → outcome
    [false, "waiting", true, false, "pending"],
    [false, "listed", true, false, "absent"],
    [false, "failed", true, false, "failed"],
    [false, "waiting", true, true, "late"],
    [false, "listed", true, true, "absent"],
    [false, "failed", true, true, "failed"],
    [false, "waiting", false, false, "off"],
    [false, "listed", false, true, "off"],
    // A notice's Open revealed another invitation, so this one's list is
    // never read again, but its row mounted.
    [true, "waiting", true, false, "shown"],
    [true, "failed", true, true, "shown"],
    [true, "listed", false, false, "shown"],
  ] as const)(
    "row %s, shares %s, chats on %s, waited too long %s: %s",
    (rowMounted, shares, chatsOn, waitedTooLong, outcome) => {
      expect(invitationOutcome({ progress: { rowMounted, shares }, chatsOn, waitedTooLong })).toBe(
        outcome,
      );
    },
  );
});

describe("nextInvitationList", () => {
  it.each([
    ["waiting", true, "listed"],
    ["waiting", false, "failed"],
    ["listed", true, "listed"],
    ["listed", false, "failed"],
    ["failed", true, "failed"],
    ["failed", false, "failed"],
  ] as const)("%s, then a read that answered %s, is %s", (current, listed, next) => {
    expect(nextInvitationList(current, listed)).toBe(next);
  });
});
