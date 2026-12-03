import { appWords } from "@dohc/interface-words/apps";
import type { AppReview, PhoneApp } from "../server/phoneApps";

/**
 * Which of an app review's controls show in this build. Approve, Allow and Open write through the server, so they wait
 * for phone writes (canOpenApps.ts). Approving opens the app too, where this build can. Revoke shows wherever an approval or an allowing stands, even when the app needs
 * another review: an approval holds on every phone of the account, and an allowing on every device.
 */
export function reviewControls(
  review: Pick<AppReview, "approved" | "revocable" | "member" | "capabilityChange"> & {
    readonly restorable?: boolean;
  },
  build: { readonly phoneWrites: boolean; readonly canOpen: boolean },
) {
  const change = review.capabilityChange;
  const [andOpen, alone] = review.restorable
    ? [appWords.restoreAndOpen, appWords.restore]
    : !change
      ? [appWords.approveAndOpen, appWords.approve]
      : change.unchanged
        ? [appWords.updateAndOpen, appWords.update]
        : [appWords.approveChangesAndOpen, appWords.approveChanges];
  return {
    open: review.approved && build.canOpen,
    approve:
      review.approved || !build.phoneWrites
        ? null
        : review.member
          ? appWords.allowAndOpen
          : build.canOpen
            ? andOpen
            : alone,
    revoke: review.revocable && !review.restorable,
  };
}

export function reviewStatus(
  review: Pick<AppReview, "approved" | "member"> & { readonly restorable?: boolean },
  phoneWrites: boolean,
): string {
  if (review.approved)
    return review.member ? appWords.allowedEverywhere : appWords.approvedOnPhones;
  if (review.restorable) return appWords.earlierVersion;
  if (review.member?.consent === "changed")
    return phoneWrites ? appWords.changedToOpen : appWords.updated;
  if (!phoneWrites) return appWords.notApproved;
  return review.member ? appWords.reviewToOpen : appWords.approveToOpen;
}

export function appState(
  app: Pick<PhoneApp, "approved" | "member">,
  approvedBefore: boolean,
): string | null {
  if (app.approved) return null;
  return (app.member ? app.member.consent === "changed" : approvedBefore)
    ? appWords.update
    : appWords.toReview;
}

/** Whether tapping the app on Home opens it, rather than its review: once it is approved, where this build can. */
export const opensFromHome = (app: Pick<PhoneApp, "approved">, canOpen: boolean) =>
  app.approved && canOpen;
