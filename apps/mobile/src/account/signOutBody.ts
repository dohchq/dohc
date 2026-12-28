import { accountWords } from "@dohc/interface-words/account";
import type { DraftStore } from "../conversation/drafts";
import { countUnsent, type UnsentCaptures } from "../home/unsentCapture";
import type { AnswerDrafts } from "../notices/answerDrafts";
import type { SignIn } from "../server/account";
import type { Outbox } from "../server/outbox";

type Count = { count(signIn: SignIn): Promise<number> };

export async function signOutBody(
  signIn: SignIn,
  stores: {
    sketchDrafts: Count;
    drafts: Pick<DraftStore, "signOutCounts">;
    answerDrafts: Pick<AnswerDrafts, "count"> | null;
    pageDrafts: Count;
    keptChanges: Count;
    keptShares: { count(): Promise<number | null> } | null;
    tappedReplies: { unplaced(): boolean };
    outbox: Pick<Outbox, "signOutCounts">;
    captureQueue: { signOutCount(): number | null };
    unsentCaptures: UnsentCaptures;
  },
) {
  const { tappedReplies, outbox, keptShares } = stores;
  const [sketches, answers, pages, listChanges, shares] = await Promise.all([
    stores.sketchDrafts.count(signIn).catch(() => null),
    stores.answerDrafts?.count() ?? null,
    stores.pageDrafts.count(signIn).catch(() => null),
    stores.keptChanges.count(signIn).catch(() => null),
    keptShares ? keptShares.count() : 0,
  ]);
  // A reply tapped during a slow folder read can already be in its draft by now.
  // Check both sides of the draft read for replies still waiting to get there.
  const unplaced = tappedReplies.unplaced();
  const drafts = await stores.drafts.signOutCounts(signIn).catch(() => null);
  const counts =
    unplaced || tappedReplies.unplaced() ? null : outbox.signOutCounts(drafts?.replies);
  const captures = stores.captureQueue.signOutCount();
  return accountWords.signOutBody(
    counts && drafts && answers !== null
      ? { ...counts, unsent: counts.unsent + drafts.unsent + answers }
      : null,
    captures === null ? null : captures + countUnsent(stores.unsentCaptures, signIn),
    sketches,
    pages,
    listChanges,
    shares,
  );
}
