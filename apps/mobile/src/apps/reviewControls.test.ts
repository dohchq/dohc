import { appWords } from "@dohc/interface-words/apps";
import { describe, expect, it } from "vitest";
import type { MemberConsent } from "../server/phoneApps";
import { appState, opensFromHome, reviewControls, reviewStatus } from "./reviewControls";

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
const writes = { phoneWrites: true, canOpen: true };
const readOnly = { phoneWrites: false, canOpen: false };

describe("an app review's controls", () => {
  it("offers Approve and open for the owner's app and Allow and open for a Member app, only with phone writes", () => {
    expect(reviewControls(owner, writes)).toEqual({
      open: false,
      approve: appWords.approveAndOpen,
      approving: appWords.approving,
      revoke: false,
    });
    expect(reviewControls(owner, { phoneWrites: true, canOpen: false }).approve).toBe(
      appWords.approve,
    );
    expect(reviewControls(member("none"), writes)).toEqual({
      open: false,
      approve: appWords.allowAndOpen,
      approving: appWords.allowing,
      revoke: false,
    });
    expect(reviewControls(owner, readOnly).approve).toBeNull();
    expect(reviewControls(member("changed"), readOnly).approve).toBeNull();
  });

  it("names an update's approval by whether the server found its permissions changed", () => {
    const cantOpen = { phoneWrites: true, canOpen: false };
    expect(reviewControls(update(true), writes).approve).toBe(appWords.updateAndOpen);
    expect(reviewControls(update(true), cantOpen).approve).toBe(appWords.update);
    expect(reviewControls(update(false), writes).approve).toBe(appWords.approveChangesAndOpen);
    expect(reviewControls(update(false), cantOpen).approve).toBe(appWords.approveChanges);
    expect(reviewControls(update(true), readOnly).approve).toBeNull();
    expect(reviewControls({ ...update(true), approved: true }, writes).approve).toBeNull();
    expect(reviewControls(update(true), writes).approving).toBe(appWords.updating);
    expect(reviewControls(update(false), cantOpen).approving).toBe(appWords.approving);
    expect(reviewControls({ ...update(true), approved: true }, writes).approving).toBeNull();
  });

  it("opens an approved app only in a build that runs apps", () => {
    expect(reviewControls({ ...owner, approved: true, revocable: true }, writes)).toMatchObject({
      open: true,
      approve: null,
    });
    expect(reviewControls(member("current", true, true), readOnly).open).toBe(false);
  });

  it("keeps Revoke without phone writes, and for a Member app that needs another review", () => {
    expect(reviewControls({ ...owner, approved: true, revocable: true }, readOnly).revoke).toBe(
      true,
    );
    expect(reviewControls(member("changed", false, true), readOnly)).toEqual({
      open: false,
      approve: null,
      approving: null,
      revoke: true,
    });
    expect(reviewControls(member("changed", false, true), writes)).toEqual({
      open: false,
      approve: appWords.allowAndOpen,
      approving: appWords.allowing,
      revoke: true,
    });
  });

  it("says what a review waits for", () => {
    expect(reviewStatus(owner, true)).toBe(appWords.approveToOpen);
    expect(reviewStatus(owner, false)).toBe(appWords.notApproved);
    expect(reviewStatus({ ...owner, approved: true }, false)).toBe(appWords.approvedOnPhones);
    expect(reviewStatus(member("none"), true)).toBe(appWords.reviewToOpen);
    expect(reviewStatus(member("changed"), true)).toBe(appWords.changedToOpen);
    expect(reviewStatus(member("changed"), false)).toBe(appWords.updated);
    expect(reviewStatus(member("current", true), false)).toBe(appWords.allowedEverywhere);
  });

  it("uses restore controls and earlier-version status for a restorable version and hides Revoke", () => {
    const restorable = { ...owner, revocable: true, restorable: true };
    expect(reviewControls(restorable, writes)).toEqual({
      open: false,
      approve: appWords.restoreAndOpen,
      approving: appWords.restoring,
      revoke: false,
    });
    expect(reviewControls(restorable, { phoneWrites: true, canOpen: false })).toEqual({
      open: false,
      approve: appWords.restore,
      approving: appWords.restoring,
      revoke: false,
    });
    expect(reviewControls(restorable, readOnly)).toEqual({
      open: false,
      approve: null,
      approving: null,
      revoke: false,
    });
    expect(reviewStatus(restorable, true)).toBe(appWords.earlierVersion);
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

describe("Home's tap on an app", () => {
  it("opens an approved app where the build can, and otherwise its review", () => {
    expect(opensFromHome({ approved: true }, true)).toBe(true);
    expect(opensFromHome({ approved: false }, true)).toBe(false);
    expect(opensFromHome({ approved: true }, false)).toBe(false);
  });
});
