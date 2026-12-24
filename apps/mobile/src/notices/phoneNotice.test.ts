import { describe, expect, it } from "vitest";
import type { AccountWorkspace } from "../server/api";
import type { NoticeRecord } from "../server/notices";
import type { WorkspaceList } from "../server/workspaceList";
import { phoneTarget } from "./phoneNotice";

const record: NoticeRecord = {
  noticeId: "n1",
  changeSeq: 1,
  workspaceId: "w1",
  recipientShareId: null,
  kind: "agent-run",
  senderKind: "agent",
  senderLabel: "Nova",
  title: "Nova replied in #trip",
  body: "The train leaves at 8:09.",
  target: { thread: "thread-1", message: "m-1", run: "r-1" },
  createdAtMs: 1000,
  readAtMs: null,
  dismissedAtMs: null,
  expiresAtMs: 10_000,
};

const trip: AccountWorkspace = {
  workspaceId: "w1",
  name: "Trip",
  canOpen: true,
  showOnPhone: true,
};
const listed = (
  workspaces: readonly AccountWorkspace[],
  pending: readonly string[] = [],
): WorkspaceList => ({ status: "ready", workspaces, problem: null, pending: new Set(pending) });

describe("where a Notice opens on the phone", () => {
  it("opens a thread at its message in the Notice's own workspace", () => {
    expect(phoneTarget(record, listed([trip]))).toEqual({
      kind: "thread",
      workspaceId: "w1",
      threadId: "thread-1",
      messageId: "m-1",
    });
  });

  it("opens nothing in a workspace the phone hides, can't open, doesn't own, or is still changing", () => {
    expect(phoneTarget(record, listed([{ ...trip, showOnPhone: false }]))).toBeNull();
    expect(phoneTarget(record, listed([{ ...trip, canOpen: false }]))).toBeNull();
    expect(phoneTarget(record, listed([]))).toBeNull();
    expect(phoneTarget(record, listed([trip], ["w1"]))).toBeNull();
    expect(phoneTarget(record, { status: "loading" })).toBeNull();
    expect(
      phoneTarget({ ...record, workspaceId: null, recipientShareId: "s1" }, listed([trip])),
    ).toBeNull();
  });
});
