import { appWords } from "@dohc/interface-words/apps";
import type { AppReview, PhoneApp } from "../server/phoneApps";

/**
 * Which of an app review's controls show. Open waits for an approval; approving opens the app too. Revoke shows
 * wherever an approval or an allowing stands, even when the app needs another review: an approval holds on every
 * phone of the account, and an allowing on every device.
 */
export function reviewControls(
  review: Pick<AppReview, "approved" | "revocable" | "member" | "capabilityChange"> & {
    readonly restorable?: boolean;
  },
) {
  const change = review.capabilityChange;
  const [andOpen, running] = review.member
    ? [appWords.allowAndOpen, appWords.allowing]
    : review.restorable
      ? [appWords.restoreAndOpen, appWords.restoring]
      : !change
        ? [appWords.approveAndOpen, appWords.approving]
        : change.unchanged
          ? [appWords.updateAndOpen, appWords.updating]
          : [appWords.approveChangesAndOpen, appWords.approving];
  const offered = !review.approved;
  return {
    open: review.approved,
    approve: offered ? andOpen : null,
    /** What the approve button says while its approval runs. */
    approving: offered ? running : null,
    revoke: review.revocable && !review.restorable,
  };
}

export function reviewStatus(
  review: Pick<AppReview, "approved" | "member"> & { readonly restorable?: boolean },
): string {
  if (review.approved)
    return review.member ? appWords.allowedEverywhere : appWords.approvedOnPhones;
  if (review.restorable) return appWords.earlierVersion;
  if (review.member?.consent === "changed") return appWords.changedToOpen;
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
