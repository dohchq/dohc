import type { TappedReplies } from "../push/tappedReplies";
import type { SignIn } from "../server/account";
import type { Outbox } from "../server/outbox";
import type { DraftStore } from "./drafts";

/** The messages Sign out would delete, and those that may still send, or null when the phone can't tell. */
export async function unsentMessages(
  stores: {
    readonly outbox: Pick<Outbox, "signOutCounts">;
    readonly drafts: Pick<DraftStore, "count">;
    readonly tappedReplies: Pick<TappedReplies, "unplaced">;
  },
  signIn: SignIn,
): Promise<{ readonly unsent: number; readonly maySend: number } | null> {
  // Asked first, as one can reach its draft just after the drafts are counted.
  const unplaced = stores.tappedReplies.unplaced();
  const drafts = await stores.drafts.count(signIn).catch(() => null);
  const counts = stores.outbox.signOutCounts();
  if (!counts || drafts === null || unplaced) return null;
  return { ...counts, unsent: counts.unsent + drafts };
}
