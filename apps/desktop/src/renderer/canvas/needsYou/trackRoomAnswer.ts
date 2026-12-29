import type { TrackAnswer } from "../../workbench/chatThreadView";
import type { NeedsYouStore } from "./NeedsYou";
import { chatQuestionId } from "./needsYouStack";

// The Room can disappear while the reply saves. Its home owns the send and
// remembers which questions still need to be marked with the saved message.
export function trackRoomAnswer(
  { drafts, sends, stack }: NeedsYouStore,
  notice: (words: string) => void,
): TrackAnswer {
  return (send, history) => {
    const questions = (send.resolves ?? []).map(({ messageId, chosenOption }) => ({
      id: chatQuestionId(send.threadId, messageId),
      messageId,
      chosenOption,
    }));
    if (questions.some(({ id }) => sends.of(id).sending)) {
      notice("Your answer is still sending.");
      return null;
    }
    // A reply started in quick review may already be in the Room before
    // its card has mounted to reconcile the interrupted send.
    for (const { id } of questions) {
      const { attempt, posted } = drafts.chat(id);
      if (
        posted ||
        (attempt &&
          history?.some(
            (m) =>
              m.threadId === send.threadId &&
              m.id === attempt.messageId &&
              m.deletedAtMs === undefined,
          ))
      ) {
        notice("Your reply was saved. Select the number on the canvas tab to finish.");
        return null;
      }
    }
    const pending = questions.map((q) => ({ ...q, end: sends.begin(q.id) }));
    // A Room poll, including a batch, can be resumed from quick review
    // before the Room mounts again. All its choices share one reply ID.
    const replyId = send.messageId;
    if (replyId) {
      for (const { id, chosenOption } of pending)
        drafts.setChat(id, (current) => ({
          ...current,
          attempt: { messageId: replyId, chosenOption },
        }));
    }
    return (result) => {
      for (const { id, messageId, chosenOption, end } of pending) {
        if (result) {
          // A switch of homes may leave only the saved reply ID in the receipt.
          const unconfirmed =
            "failure" in result || result.resolveFailures?.some((f) => f.messageId === messageId);
          if (unconfirmed || drafts.written(id)) {
            const posted = { messageId: result.message.id, body: send.body, chosenOption };
            drafts.setChat(id, (current) => ({ ...current, posted }));
          }
          if (!unconfirmed && stack.holds(id)) {
            if (drafts.written(id)) stack.ended(id, true);
            else stack.answered(id, "Sent your answer.");
          }
        }
        end?.();
      }
    };
  };
}
