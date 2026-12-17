import { appWords } from "@dohc/interface-words/apps";
import type { AppReview, PhoneApp } from "../server/phoneApps";

/**
 * Which of an app review's controls show. Open waits for a phone approval; approving opens the app too. Revoke shows
 * wherever a phone approval stands, and applies only on this account's phones.
 */
export function reviewControls(
  review: Pick<AppReview, "approved" | "revocable" | "member" | "capabilityChange"> & {
    readonly restorable?: boolean;
  },
) {
  const change = review.capabilityChange;
  const [andOpen, running] = review.member
    ? [appWords.approveAndOpen, appWords.approving]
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
  if (review.approved) return appWords.approvedOnPhones;
  if (review.restorable) return appWords.earlierVersion;
  return appWords.approveToOpen;
}

export function appState(
  app: Pick<PhoneApp, "approved" | "member">,
  approvedBefore: boolean,
): string | null {
  if (app.approved) return null;
  return !app.member && approvedBefore ? appWords.update : appWords.toReview;
}
