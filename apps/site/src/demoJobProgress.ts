import { GUESTS, demoFieldId } from "./demoCollection";
import type { DemoState } from "./demoStore";

/** Whose payment the visitor's job is to record. No scripted moment touches Paid. */
export const JOB_GUEST = "Priya";
const guestName = demoFieldId(GUESTS, "Name");
const guestId = GUESTS.seed.find((row) => row.values[guestName] === JOB_GUEST)!.id;

/**
 * Priya's Paid box in the Guests Collection: true or false, or null when the
 * visitor deleted or renamed her record or gave two travelers the same name.
 */
export function jobGuestPaid(state: DemoState): boolean | null {
  const paid = demoFieldId(GUESTS, "Paid");
  const matches = state.records[GUESTS.path]?.filter((row) => row.values[guestName] === JOB_GUEST);
  return matches?.length === 1 && matches[0]!.id === guestId
    ? matches[0]!.values[paid] === true
    : null;
}

/** What the visitor has looked at since Priya was marked paid. Kept for this visit only. */
export type JobSeen = {
  // The tab that was open when Priya was marked paid.
  tickedIn: string | null;
  sawOtherView: boolean;
  sawHistory: boolean;
};

/**
 * Follows the job as the demo changes. `views` are the two places that show
 * Priya's Paid box. Seeing it in the one the tick did not happen in, and
 * opening History, each count once Priya is paid. Unticking starts over.
 */
export function nextJobSeen(
  seen: JobSeen | null,
  now: {
    paid: boolean;
    activeTab: string | null;
    historyOpen: boolean;
    views: readonly string[];
  },
): JobSeen | null {
  if (!now.paid) return null;
  const base = seen ?? { tickedIn: now.activeTab, sawOtherView: false, sawHistory: false };
  const sawOtherView =
    base.sawOtherView ||
    (now.activeTab !== null &&
      now.activeTab !== base.tickedIn &&
      now.views.includes(now.activeTab));
  const sawHistory = base.sawHistory || now.historyOpen;
  return sawOtherView === base.sawOtherView && sawHistory === base.sawHistory && seen
    ? seen
    : { ...base, sawOtherView, sawHistory };
}
