import { NOTICE_TITLE_MAX_CHARS } from "@dohc/workspace-contracts/relay";
import { describe, expect, it } from "vitest";
import { agentCommentNotice } from "./agentCommentNotice";

const comment = {
  workspaceId: "ws-1",
  threadId: "thread-1",
  messageId: "message-1",
  started: true,
  path: "notes/plan.md",
  authorName: "Nova",
  body: "## Timing\n\nIs **5** too early?",
  syncing: true,
};

describe("agentCommentNotice", () => {
  it("names the agent and the file, with the comment's opening words", () => {
    expect(agentCommentNotice(comment)).toEqual({
      workspaceId: "ws-1",
      noticeId: "agent-comment:ws-1:message-1",
      kind: "agent-run",
      title: "Nova commented on plan.md",
      body: "Timing: Is 5 too early?",
      // The comment's own message, so the row reads as a reply, not a failure.
      target: { thread: "thread-1", message: "message-1" },
    });
  });

  it("opens a reply at the reply, and stays on this computer while sync is paused", () => {
    const notice = agentCommentNotice({ ...comment, started: false, syncing: false });
    expect(notice.title).toBe("Nova replied to a comment on plan.md");
    expect(notice.target).toEqual({ thread: "thread-1", message: "message-1" });
    expect(notice.onlyHere).toBe(true);
  });

  it("cuts a long file name to the title limit", () => {
    const notice = agentCommentNotice({ ...comment, path: `${"a".repeat(300)}.md` });
    expect([...notice.title].length).toBeLessThanOrEqual(NOTICE_TITLE_MAX_CHARS);
    expect(notice.title.startsWith("Nova commented on aaa")).toBe(true);
  });
});
