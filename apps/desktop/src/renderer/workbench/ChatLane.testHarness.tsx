import { useState, type ComponentProps } from "react";
import { ChatLane } from "./ChatLane";
import type { ComposerPollDraft } from "./chatPoll";
import { createTextDraft, useTextDraft, type TextDraft } from "./textDraft";

type LaneProps = ComponentProps<typeof ChatLane>;
// The Room keeps the lane's unsent message, its poll and each reply's draft.
export function RoomLane(
  props: Omit<LaneProps, "draft" | "room"> & {
    room?: Partial<LaneProps["room"]>;
    answersDraft?: TextDraft;
  },
) {
  const { room, answersDraft, ...rest } = props;
  const text = useTextDraft();
  const answers = useTextDraft();
  const [poll, setPoll] = useState<ComposerPollDraft | null>(null);
  const [replies] = useState(() => new Map<string, TextDraft>());
  const replyDraft = (messageId: string) => {
    const draft = replies.get(messageId) ?? createTextDraft();
    replies.set(messageId, draft);
    return draft;
  };
  return (
    <ChatLane
      {...rest}
      draft={{ text, answers: answersDraft ?? answers, poll, onPollChange: setPoll }}
      room={{ title: "Trip", picker: null, picture: null, replyDraft, ...room }}
    />
  );
}
