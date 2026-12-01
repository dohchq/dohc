// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ChatDecisionRecord, ChatMessageRecord } from "../../ipc/bridgeContract";
import { message } from "./ChatsView.testHarness";
import {
  MultiPollDock,
  eligibleBatchPolls,
  formatBatchPollReply,
  nextUnansweredPollId,
  type BatchPollDraft,
  type BatchPollItem,
} from "./MultiPollDock";

function pollItem(
  id: string,
  body: string,
  options: string[],
  overrides: Partial<ChatMessageRecord> = {},
): BatchPollItem {
  const msg = message({
    id,
    body,
    authorKind: "agent",
    authorDisplayName: "Nova",
    ...overrides,
  });
  const decision: ChatDecisionRecord = {
    threadId: msg.threadId,
    messageId: msg.id,
    state: "open",
    atMs: msg.createdAtMs,
    options,
  };
  return { message: msg, decision };
}

describe("eligibleBatchPolls", () => {
  it("keeps only trailing top-level open polls in the newest poll's thread after the last human message", () => {
    const stale = pollItem("q0", "Old poll", ["A", "B"], { createdAtMs: 1 });
    const human = message({ id: "h1", body: "Carry on", authorKind: "human", createdAtMs: 2 });
    const q1 = pollItem("q1", "1. First?", ["A", "B"], { createdAtMs: 3 });
    const sideReply = pollItem("q-side", "Side poll", ["A", "B"], {
      parentMessageId: "h1",
      createdAtMs: 4,
    });
    const deleted = pollItem("q-del", "Gone", ["A", "B"], { deletedAtMs: 5, createdAtMs: 5 });
    const otherThread = pollItem("q-other", "Other thread", ["A", "B"], {
      threadId: "thread-2",
      createdAtMs: 6,
    });
    const bare = message({ id: "q-bare", body: "Open?", authorKind: "agent", createdAtMs: 7 });
    const q2 = pollItem("q2", "2. Second?", ["C", "D"], { createdAtMs: 8 });
    const messages = [
      stale.message,
      human,
      q1.message,
      sideReply.message,
      deleted.message,
      otherThread.message,
      bare,
      q2.message,
    ];
    const decisions = new Map<string, ChatDecisionRecord>([
      [stale.message.id, stale.decision],
      [q1.message.id, q1.decision],
      [sideReply.message.id, sideReply.decision],
      [deleted.message.id, deleted.decision],
      [otherThread.message.id, otherThread.decision],
      [bare.id, { threadId: "thread-1", messageId: bare.id, state: "open", atMs: 7 }],
      [q2.message.id, q2.decision],
    ]);

    expect(eligibleBatchPolls(messages, decisions).map((item) => item.message.id)).toEqual([
      "q1",
      "q2",
    ]);
  });
});

describe("formatBatchPollReply", () => {
  it("formats numbered choices, optional notes, and free-form answers without scanning preset options as user text", () => {
    const polls = [
      pollItem("q1", "1. Scope?", ["All @[plan.md]", "Small"]),
      pollItem("q2", "2. Look?", ["Familiar", "Fresh"]),
      pollItem("q3", "3. Data?", ["Synced", "Local"]),
    ];
    const drafts = new Map<string, BatchPollDraft>([
      ["q1", { mode: "option", option: "All @[plan.md]", text: "" }],
      ["q2", { mode: "other", text: "Dark warm paper\nwith crisp icons" }],
      ["q3", { mode: "option", option: "Synced", text: "See @[notes.md]" }],
    ]);

    const formatted = formatBatchPollReply(polls, drafts);
    expect(formatted).toEqual({
      body: [
        "1. All @[plan.md]",
        "2. Dark warm paper\n   with crisp icons",
        "3. Synced\n   See @[notes.md]",
      ].join("\n\n"),
      resolves: [
        { messageId: "q1", chosenOption: "All @[plan.md]" },
        { messageId: "q2" },
        { messageId: "q3", chosenOption: "Synced" },
      ],
      userNotesText: "Dark warm paper\nwith crisp icons\nSee @[notes.md]",
    });
  });

  it("omits numbering when only one poll remains in a sticky batch", () => {
    const polls = [pollItem("q1", "Data?", ["Synced", "Local"])];
    const drafts = new Map<string, BatchPollDraft>([
      ["q1", { mode: "option", option: "Synced", text: "Also fix tab lag" }],
    ]);
    expect(formatBatchPollReply(polls, drafts)).toEqual({
      body: "Synced\n\nAlso fix tab lag",
      resolves: [{ messageId: "q1", chosenOption: "Synced" }],
      userNotesText: "Also fix tab lag",
    });
  });
});

describe("MultiPollDock", () => {
  function Harness(props: {
    polls: BatchPollItem[];
    onSubmit?: () => void;
    onDecline?: () => void;
    onOuterEscape?: () => void;
  }) {
    const [drafts, setDrafts] = useState<ReadonlyMap<string, BatchPollDraft>>(new Map());
    const [activeId, setActiveId] = useState(props.polls[0]!.message.id);
    const [collapsed, setCollapsed] = useState(false);
    return (
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") props.onOuterEscape?.();
        }}
      >
        <MultiPollDock
          testIdPrefix="chats-lane"
          inset="stream"
          polls={props.polls}
          drafts={drafts}
          activeMessageId={activeId}
          collapsed={collapsed}
          sending={false}
          onSelectPage={setActiveId}
          onCollapsedChange={setCollapsed}
          onPickOption={(id, option) => {
            const next = new Map(drafts).set(id, {
              mode: "option",
              option,
              text: drafts.get(id)?.text ?? "",
            });
            setDrafts(next);
            const upcoming = nextUnansweredPollId(props.polls, next, id);
            if (upcoming) setActiveId(upcoming);
          }}
          onSelectOther={(id) =>
            setDrafts(new Map(drafts).set(id, { mode: "other", text: drafts.get(id)?.text ?? "" }))
          }
          onTextChange={(id, text) => {
            const previous = drafts.get(id);
            setDrafts(
              new Map(drafts).set(id, previous ? { ...previous, text } : { mode: "other", text }),
            );
          }}
          onSubmit={props.onSubmit ?? vi.fn()}
          onDecline={props.onDecline ?? vi.fn()}
        />
      </div>
    );
  }

  it("shows full multi-line prompts, handles number keys once, validates blank custom answers, and supports Escape collapse", () => {
    const onSubmit = vi.fn();
    const onDecline = vi.fn();
    const onOuterEscape = vi.fn();
    const polls = [
      pollItem("q1", "1. Scope?\nMore detail on line 2.", ["A", "B"]),
      pollItem("q2", "2. Data?\nAlso, what feels unpleasant?", ["Synced", "Local"]),
    ];
    render(
      <Harness
        polls={polls}
        onSubmit={onSubmit}
        onDecline={onDecline}
        onOuterEscape={onOuterEscape}
      />,
    );

    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("1 of 2");
    expect(screen.getByTestId("chats-lane-multi-poll-prompt").textContent).toContain(
      "More detail on line 2.",
    );

    // Clicking Next to the final page with nothing answered shows inline validation instead of disabling Send.
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-next"));
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-submit"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId("chats-lane-multi-poll-error").textContent).toBe(
      "Pick a choice or write an answer.",
    );
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-back"));

    // Pressing "1" inside PollOptions picks Q1 once and advances to Q2 without double-picking Q2.
    const firstChoice = screen.getAllByTestId("chats-lane-multi-poll-option")[0]!;
    firstChoice.focus();
    fireEvent.keyDown(firstChoice, { key: "1" });
    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("2 of 2");
    expect(screen.getByTestId("chats-lane-multi-poll-progress").textContent).toBe(
      "1 of 2 answered",
    );
    expect(screen.getByTestId("chats-lane-multi-poll-prompt").textContent).toContain(
      "Also, what feels unpleasant?",
    );

    // Key "3" selects "Your own answer" (options.length + 1) and focuses the textarea.
    fireEvent.keyDown(screen.getByTestId("chats-lane-multi-poll"), { key: "3" });
    expect(screen.getByTestId("chats-lane-multi-poll-other").dataset.chosen).toBe("true");

    // Submitting with blank custom answer shows inline error instead of sending.
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-submit"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId("chats-lane-multi-poll-error").textContent).toBe(
      "Write an answer or pick a choice.",
    );

    // Typing clears the error and Cmd/Ctrl+Enter submits.
    const note = screen.getByTestId("chats-lane-multi-poll-note");
    fireEvent.change(note, { target: { value: "Keep it local with export" } });
    expect(screen.queryByTestId("chats-lane-multi-poll-error")).toBeNull();
    fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledOnce();

    // Escape collapses locally without bubbling to outer listeners, and Decline works from collapsed bar.
    fireEvent.keyDown(screen.getByTestId("chats-lane-multi-poll"), { key: "Escape" });
    expect(onOuterEscape).not.toHaveBeenCalled();
    expect(screen.getByTestId("chats-lane-multi-poll-collapsed")).toBeTruthy();
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-decline"));
    expect(onDecline).toHaveBeenCalledOnce();
  });
});
