import { cutText } from "@dohc/workspace-contracts/names";
import { NOTICE_TITLE_MAX_CHARS } from "@dohc/workspace-contracts/relay";
import { noticeAgentName, replyExcerpt } from "../agents/chatDispatchService";
import type { PostNoticeInput } from "./noticeStore";

export interface AgentComment {
  workspaceId: string;
  threadId: string;
  messageId: string;
  // A new comment, or a reply in one.
  started: boolean;
  // The file's path when the comment was made; only its name shows.
  path: string | null;
  authorName: string | undefined;
  body: string;
  // While sync is paused, the notice and the comment's words stay on this computer.
  syncing: boolean;
}

// "Nova commented on plan.md", with the comment's opening words, so the
// person learns their agent left a comment. It opens the file at that
// comment, and at the reply when it is one. Naming the message also marks it
// as a reply rather than a failed run's reason.
export function agentCommentNotice(comment: AgentComment): PostNoticeInput {
  const agent = noticeAgentName(comment.authorName);
  const what = comment.started ? `${agent} commented on` : `${agent} replied to a comment on`;
  const name = comment.path?.split("/").at(-1) || "a file";
  return {
    workspaceId: comment.workspaceId,
    noticeId: `agent-comment:${comment.workspaceId}:${comment.messageId}`,
    kind: "agent-run",
    title: `${what} ${cutText(name, NOTICE_TITLE_MAX_CHARS - [...`${what} `].length)}`,
    body: replyExcerpt(comment.body),
    target: { thread: comment.threadId, message: comment.messageId },
    ...(comment.syncing ? {} : { onlyHere: true as const }),
  };
}
