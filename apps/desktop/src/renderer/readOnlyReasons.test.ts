import { describe, expect, it } from "vitest";
import {
  CONNECTION_LOST_REASON,
  editingStopped,
  NOT_SAVED_REASON,
  readOnlyReasons,
  transitionReason,
} from "./readOnlyReasons";

const NONE = {
  gone: false,
  accessEnded: false,
  shared: false,
  transition: undefined,
  notSaved: false,
  livePaused: undefined,
};
const TURN = { readOnlyWhileEditing: true, readOnlyCause: "reconnecting" } as const;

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

  it("adds the reason a session became read-only", () => {
    expect(readOnlyReasons({ ...NONE, transition: CONNECTION_LOST_REASON })).toEqual([
      "dohc lost its live connection to this page. Choose Reopen to keep editing.",
    ]);
  });

  it("says dohc could not save once the refused edit's row is dismissed", () => {
    expect(readOnlyReasons({ ...NONE, notSaved: true })).toEqual([
      "dohc could not save this page. Choose Reopen to edit it again.",
    ]);
  });

  it("says live editing is paused, and where to continue", () => {
    expect(readOnlyReasons({ ...NONE, livePaused: "refused" })).toEqual([
      "Live editing is paused for this page. Open Live documents to continue.",
    ]);
    expect(readOnlyReasons({ ...NONE, livePaused: "full" })).toEqual([
      "Live editing is paused until pending edits reach the server.",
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

  it("gives no sentence for a cause whose own notice states it", () => {
    expect(readOnlyReasons(NONE)).toEqual([]);
  });
});

describe("the next step", () => {
  it("offers Reopen, which starts a fresh session for every tab", () => {
    expect(CONNECTION_LOST_REASON).toBe(
      "dohc lost its live connection to this page. Choose Reopen to keep editing.",
    );
    expect(NOT_SAVED_REASON).toBe("dohc could not save this page. Choose Reopen to edit it again.");
  });
});

describe("transitionReason", () => {
  it("says why a session became read-only", () => {
    expect(transitionReason({ ...TURN, readOnlyCause: "lineage-failure" })).toBe(
      "dohc could not replace this page. Choose Try again to finish.",
    );
    expect(transitionReason(TURN)).toBe(CONNECTION_LOST_REASON);
    expect(transitionReason({ ...TURN, readOnlyCause: "live-stopped" })).toBe(
      "Live editing stopped for this page. Choose Reopen to try again.",
    );
    expect(transitionReason({ ...TURN, readOnlyCause: "access-ended" })).toBeUndefined();
    expect(transitionReason({ ...TURN, readOnlyWhileEditing: false })).toBeUndefined();
  });
});

describe("editingStopped", () => {
  const OPEN = { ...TURN, permanentFailureWhileEditing: false };

  it("raises a page that stopped taking edits and Reopen can start again", () => {
    expect(editingStopped(OPEN)?.reason).toBe("dohc lost its live connection to this page.");
    expect(editingStopped({ ...OPEN, readOnlyCause: "live-stopped" })?.reason).toBe(
      "Live editing stopped for this page.",
    );
    expect(
      editingStopped({ ...OPEN, readOnlyWhileEditing: false, permanentFailureWhileEditing: true })
        ?.reason,
    ).toBe("dohc could not save this page.");
  });

  it("raises nothing for access that ended or a replacement with its own Try again", () => {
    expect(editingStopped({ ...OPEN, readOnlyCause: "access-ended" })).toBeNull();
    expect(editingStopped({ ...OPEN, readOnlyCause: "lineage-failure" })).toBeNull();
    expect(editingStopped({ ...OPEN, readOnlyWhileEditing: false })).toBeNull();
  });

  it("answers the same object each render, so its notice files once", () => {
    expect(editingStopped(OPEN)).toBe(editingStopped({ ...OPEN }));
  });
});
