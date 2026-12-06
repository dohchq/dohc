import {
  NOTICE_BODY_MAX_CHARS,
  NOTICE_SENDER_LABEL_MAX_CHARS,
  NOTICE_TITLE_MAX_CHARS,
} from "@dohc/workspace-contracts/relay";
import {
  directMessagePreview,
  type DirectConversation,
} from "@dohc/security-contract/direct-messages";
import type { PhoneNotice } from "./phoneNotice";

const cut = (text: string, max: number) => {
  const points = [...text];
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
};

/**
 * Derives unread direct-message rows for Notices from live DirectStore data.
 * Offline cached conversations (`live === false`) produce no synthetic Notices so stale
 * cached unread counts are never treated as fresh attention.
 */
export function presentDirectNotices(
  viewerId: string,
  conversations: readonly DirectConversation[],
  live: boolean,
  onOpen: (conversationId: string, name: string) => void,
): PhoneNotice[] {
  if (!live) return [];
  return conversations.flatMap(({ conversationId, person, last, unread }) => {
    if (unread === 0 || person.blocked) return [];
    const viewerReplied = last.authorId === viewerId;
    const name = cut(
      person.name ?? (viewerReplied ? null : last.authorName) ?? "Someone",
      NOTICE_SENDER_LABEL_MAX_CHARS,
    );
    const body = viewerReplied
      ? unread === 1
        ? "1 unread message"
        : `${unread} unread messages`
      : cut(directMessagePreview(last).replace(/\s+/gu, " ").trim(), NOTICE_BODY_MAX_CHARS);
    return [
      {
        id: `direct:${conversationId}:${last.seq}`,
        direct: { conversationId, seq: last.seq },
        senderKind: "person",
        senderLabel: name,
        title: cut(`${name} messaged you`, NOTICE_TITLE_MAX_CHARS),
        ...(body === "" ? {} : { body }),
        minutesAgo: 0,
        atMs: last.createdAtMs,
        read: false,
        open: "open",
        onOpen: () => onOpen(conversationId, name),
        dismissible: true,
      } satisfies PhoneNotice,
    ];
  });
}
