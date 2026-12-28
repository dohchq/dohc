import type { TrackAnswer } from "../../workbench/chatThreadView";
import type { NeedsYouStore } from "./NeedsYou";
import { chatQuestionId } from "./needsYouStack";

// The Room can disappear while the reply saves. Its home owns the send and
// remembers which questions still need to be marked with the saved message.
export function trackRoomAnswer(
  { drafts, sends, stack }: NeedsYouStore,
  notice: (words: string) => void,
): TrackAnswer {
  return (send) => {
    const questions = (send.resolves ?? []).map(({ messageId, chosenOption }) => ({
      id: chatQuestionId(send.threadId, messageId),
      messageId,
      chosenOption,
    }));
    if (questions.some(({ id }) => drafts.chat(id).posted)) {
      notice("Your reply was saved. Select the number on the canvas tab to finish.");
      return null;
    }
    if (questions.some(({ id }) => sends.of(id).sending)) {
      notice("Your answer is still sending.");
      return null;
    }
    const pending = questions.map((q) => ({ ...q, end: sends.begin(q.id) }));
    return (result) => {
      for (const { id, messageId, chosenOption, end } of pending) {
        if (result?.resolveFailures?.some((f) => f.messageId === messageId)) {
          const posted = { messageId: result.message.id, body: send.body, chosenOption };
          drafts.setChat(id, (current) => ({ ...current, posted }));
        } else if (result && stack.holds(id) && !drafts.written(id)) {
          stack.answered(id, "Sent your answer.");
        }
        end?.();
      }
    };
  };
}
