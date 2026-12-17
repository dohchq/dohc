import { describe, expect, it, vi } from "vitest";
import type { AccountWorkspace } from "../server/api";
import type { NoticeRecord } from "../server/notices";
import type { WorkspaceList } from "../server/workspaceList";
import { phoneTarget, presentNotice } from "./phoneNotice";
import { noticeRowAccessibility } from "./rowAccessibility";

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
  role: "owner",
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

  it("opens an agent's sign-in in Settings, and nothing for a share or a removed target", () => {
    expect(
      phoneTarget({ ...record, target: { settings: "agents", agent: "p-1" } }, listed([])),
    ).toEqual({ kind: "agents" });
    expect(phoneTarget({ ...record, target: { share: "s1" } }, listed([trip]))).toBeNull();
    expect(phoneTarget({ ...record, target: null }, listed([trip]))).toBeNull();
  });
});

describe("where a Notice about a file opens on the phone", () => {
  const about = (path: string, more: Partial<NonNullable<NoticeRecord["target"]>> = {}) => ({
    ...record,
    target: { path, ...more },
  });

  it("opens a sketch in both owned and joined workspaces, and stays pending while workspace list loads", () => {
    expect(phoneTarget(about("plans/route.excalidraw"), listed([trip]))).toEqual({
      kind: "sketch",
      workspaceId: "w1",
      path: "plans/route.excalidraw",
    });
    expect(
      phoneTarget(about("plans/route.excalidraw"), listed([{ ...trip, role: "member" }])),
    ).toEqual({
      kind: "sketch",
      workspaceId: "w1",
      path: "plans/route.excalidraw",
    });
    const pendingRow = presentNotice(about("plans/route.excalidraw"), {
      list: { status: "loading" },
      currentWorkspaceId: null,
      open: () => {},
    });
    expect(pendingRow.elsewhere).toBeUndefined();
    expect(pendingRow.open).toBeUndefined();
    const failedRow = presentNotice(about("plans/route.excalidraw"), {
      list: { status: "failed", problem: "offline" },
      currentWorkspaceId: null,
      open: () => {},
    });
    expect(failedRow.elsewhere).toBe(true);
  });

  it("opens an image, a PDF, a table, text, or audio in the file viewer", () => {
    for (const path of [
      "photos/view.png",
      "tickets.pdf",
      "budget.csv",
      "notes.txt",
      "voice/memo.mp3",
    ])
      expect(phoneTarget(about(path), listed([trip])), path).toEqual({
        kind: "file",
        workspaceId: "w1",
        path,
      });
  });

  it("opens nothing for an automation's file or a file the phone has no viewer for", () => {
    expect(phoneTarget(about("budget/automations.yaml"), listed([trip]))).toBeNull();
    expect(
      phoneTarget(about("budget/report.csv", { automation: "a1", run: "r1" }), listed([trip])),
    ).toBeNull();
    expect(phoneTarget(about("scripts/sync.ts"), listed([trip]))).toBeNull();
  });
});

describe("a Notice's row", () => {
  const context = { list: listed([trip]), currentWorkspaceId: "w2", open: vi.fn() };

  it("offers an automation failure no Try again, Run now, or other automation action", () => {
    const failed = presentNotice(
      {
        ...record,
        kind: "automation-failed",
        senderKind: "automation",
        target: { path: "budget/automations.yaml", automation: "a1", run: "r1" },
      },
      context,
    );
    expect(failed.retry).toBeUndefined();
    expect(failed.retryTarget).toBeUndefined();
    expect(noticeRowAccessibility(failed).actions.map((action) => action.label)).toEqual([
      "Mark read",
      "Copy error details",
      "Done",
    ]);
  });

  describe("Reply on a mention", () => {
    const mention: NoticeRecord = {
      ...record,
      kind: "mention",
      senderKind: "person",
      senderLabel: "Maya Chen",
      title: "Maya Chen mentioned you in #planning",
      target: { thread: "thread-1", message: "m-1" },
    };
    const target = { workspaceId: "w1", threadId: "thread-1", messageId: "m-1" };
    const labels = (notice: ReturnType<typeof presentNotice>) =>
      noticeRowAccessibility(notice).actions.map((action) => action.label);

    it("puts Reply where Open was, through the one handler, then the marks, Copy and Done", () => {
      const reply = vi.fn();
      const open = vi.fn();
      const notice = presentNotice(mention, {
        ...context,
        open,
        reply,
        action: { kind: "reply", target },
      });
      expect(notice.open).toBe("reply");
      expect(labels(notice)).toEqual(["Reply", "Mark read", "Copy notice details", "Done"]);
      notice.onOpen?.();
      expect(reply).toHaveBeenCalledWith(mention);
      expect(open).not.toHaveBeenCalled();
    });
  });
});
