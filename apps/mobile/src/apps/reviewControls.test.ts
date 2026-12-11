import { appWords } from "@dohc/interface-words/apps";
import { describe, expect, it } from "vitest";
import type { MemberConsent } from "../server/phoneApps";
import { appState, reviewControls, reviewStatus } from "./reviewControls";

const owner = { approved: false, revocable: false, member: null, capabilityChange: null };
const member = (consent: MemberConsent, approved = false, revocable = false) => ({
  approved,
  revocable,
  member: { name: "tracker", author: "Ana", consent },
  capabilityChange: null,
});
const update = (unchanged: boolean) => ({
  ...owner,
  capabilityChange: {
    previousPublicationId: "a".repeat(64),
    unchanged,
    addedDatasetIds: [],
    changedDatasetIds: unchanged ? [] : ["registrations-id"],
    addedOperationNames: {},
  },
});
describe("an app review's controls", () => {
  it("offers Approve and open for the owner's app and Allow and open for a Member app", () => {
    expect(reviewControls(owner)).toEqual({
      open: false,
      approve: appWords.approveAndOpen,
      approving: appWords.approving,
      revoke: false,
    });
    expect(reviewControls(member("none"))).toEqual({
      open: false,
      approve: appWords.allowAndOpen,
      approving: appWords.allowing,
      revoke: false,
    });
  });

  it("names an update's approval by whether the server found its permissions changed", () => {
    expect(reviewControls(update(true)).approve).toBe(appWords.updateAndOpen);
    expect(reviewControls(update(false)).approve).toBe(appWords.approveChangesAndOpen);
    expect(reviewControls({ ...update(true), approved: true }).approve).toBeNull();
    expect(reviewControls(update(true)).approving).toBe(appWords.updating);
    expect(reviewControls(update(false)).approving).toBe(appWords.approving);
    expect(reviewControls({ ...update(true), approved: true }).approving).toBeNull();
  });

  it("opens an app only once it is approved", () => {
    expect(reviewControls({ ...owner, approved: true, revocable: true })).toMatchObject({
      open: true,
      approve: null,
    });
    expect(reviewControls(owner).open).toBe(false);
    expect(reviewControls(member("changed", false, true)).open).toBe(false);
    expect(reviewControls(member("current", true, true)).open).toBe(true);
  });

  it("keeps Revoke for a Member app that needs another review", () => {
    expect(reviewControls({ ...owner, approved: true, revocable: true }).revoke).toBe(true);
    expect(reviewControls(member("changed", false, true))).toEqual({
      open: false,
      approve: appWords.allowAndOpen,
      approving: appWords.allowing,
      revoke: true,
    });
  });

  it("says what a review waits for", () => {
    expect(reviewStatus(owner)).toBe(appWords.approveToOpen);
    expect(reviewStatus({ ...owner, approved: true })).toBe(appWords.approvedOnPhones);
    expect(reviewStatus(member("none"))).toBe(appWords.reviewToOpen);
    expect(reviewStatus(member("changed"))).toBe(appWords.changedToOpen);
    expect(reviewStatus(member("current", true))).toBe(appWords.allowedEverywhere);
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

  it("marks a Member app in the list until it's allowed, and a changed one as updated", () => {
    expect(appState(member("none"), true)).toBe(appWords.toReview);
    expect(appState(member("changed"), false)).toBe(appWords.update);
    expect(appState(member("current", true), false)).toBeNull();
  });

  it("marks the owner's app for review, as updated once another version was approved", () => {
    expect(appState({ approved: false, member: null }, false)).toBe(appWords.toReview);
    expect(appState({ approved: false, member: null }, true)).toBe(appWords.update);
    expect(appState({ approved: true, member: null }, true)).toBeNull();
  });
});
