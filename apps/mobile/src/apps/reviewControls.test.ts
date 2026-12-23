import { appWords } from "@dohc/interface-words/apps";
import { describe, expect, it } from "vitest";
import { reviewControls, reviewStatus } from "./reviewControls";

const owner = { approved: false, revocable: false, capabilityChange: null };

describe("an app review's controls", () => {
  it("opens an app only once it is approved on the phone", () => {
    expect(reviewControls({ ...owner, approved: true, revocable: true })).toMatchObject({
      open: true,
      approve: null,
    });
    expect(reviewControls(owner).open).toBe(false);
  });

  it("offers Revoke only when a phone approval stands", () => {
    expect(reviewControls(owner).revoke).toBe(false);
    expect(reviewControls({ ...owner, approved: true, revocable: true })).toEqual({
      open: true,
      approve: null,
      approving: null,
      revoke: true,
    });
  });

  it("uses restore controls and earlier-version status for a restorable version and hides Revoke", () => {
    const restorable = { ...owner, revocable: true, restorable: true };
    expect(reviewControls(restorable)).toEqual({
      open: false,
      approve: appWords.restoreAndOpen,
      approving: appWords.restoring,
      revoke: false,
    });
    expect(reviewStatus(restorable)).toBe(appWords.earlierVersion);
  });
});
