import { describe, expect, it } from "vitest";
import { CONNECTION_LOST_REASON, readOnlyReasons } from "./readOnlyReasons";

const NONE = {
  gone: false,
  accessEnded: false,
  shared: false,
  transition: undefined,
  notSaved: false,
  livePaused: undefined,
};

describe("readOnlyReasons", () => {
  it("says a shared document is shared to read", () => {
    expect(readOnlyReasons({ ...NONE, shared: true })).toEqual([
      "This page is shared with you to read.",
    ]);
  });

  it("says access ended in place of shared access", () => {
    expect(readOnlyReasons({ ...NONE, accessEnded: true, shared: true })).toEqual([
      "Your access to this page ended.",
    ]);
  });

  it("gives no sentence once the file is gone, whatever else applies", () => {
    expect(
      readOnlyReasons({
        gone: true,
        accessEnded: true,
        shared: true,
        transition: CONNECTION_LOST_REASON,
        notSaved: true,
        livePaused: "refused",
      }),
    ).toEqual([]);
  });
});
