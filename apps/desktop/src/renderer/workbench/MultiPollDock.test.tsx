// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { codeRanges } from "@dohc/workspace-contracts/chat-mentions";
import {
  CHAT_RESOLVES_MAX,
  type ChatDecisionRecord,
  type ChatMessageRecord,
} from "../../ipc/bridgeContract";
import { agentIdsToWake } from "../../settings/userSettings";
import { parseChatMarkdown } from "./chatMarkdownParse";
import { message } from "./ChatsView.testHarness";
import {
  MultiPollDock,
  eligibleBatchPolls,
  formatBatchPollReply,
  useBatchPolls,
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
    const agentNote = message({
      id: "a-note",
      body: "Here is some extra context between questions.",
      authorKind: "agent",
      authorDisplayName: "Nova",
      createdAtMs: 7,
    });
    const bare = message({ id: "q-bare", body: "Open?", authorKind: "agent", createdAtMs: 8 });
    const q2 = pollItem("q2", "2. Second?", ["C", "D"], { createdAtMs: 9 });
    const messages = [
      stale.message,
      human,
      q1.message,
      sideReply.message,
      deleted.message,
      otherThread.message,
      agentNote,
      bare,
      q2.message,
    ];
    const decisions = new Map<string, ChatDecisionRecord>([
      [stale.message.id, stale.decision],
      [q1.message.id, q1.decision],
      [sideReply.message.id, sideReply.decision],
      [deleted.message.id, deleted.decision],
      [otherThread.message.id, otherThread.decision],
      [bare.id, { threadId: "thread-1", messageId: bare.id, state: "open", atMs: 8 }],
      [q2.message.id, q2.decision],
    ]);

    // Batches all open top-level polls after the last human message, even when ordinary agent prose sits between them.
    expect(eligibleBatchPolls(messages, decisions).map((item) => item.message.id)).toEqual([
      "q1",
      "q2",
    ]);
  });

  it("caps the displayed batch at CHAT_RESOLVES_MAX so Send and Decline stay within the IPC limit", () => {
    const items = Array.from({ length: CHAT_RESOLVES_MAX + 3 }, (_, index) =>
      pollItem(`q-${index}`, `Question ${index}?`, ["Yes", "No"], { createdAtMs: index + 1 }),
    );
    const messages = items.map((item) => item.message);
    const decisions = new Map(items.map((item) => [item.message.id, item.decision]));
    const eligible = eligibleBatchPolls(messages, decisions);
    expect(eligible).toHaveLength(CHAT_RESOLVES_MAX);
    expect(eligible[0]?.message.id).toBe("q-0");
    expect(eligible.at(-1)?.message.id).toBe(`q-${CHAT_RESOLVES_MAX - 1}`);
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

  it("preserves fenced code blocks on line-start when formatting free-form batch answers", () => {
    const polls = [
      pollItem("q1", "1. Snippet?", ["A", "B"]),
      pollItem("q2", "2. Ship?", ["Yes", "No"]),
    ];
    const drafts = new Map<string, BatchPollDraft>([
      ["q1", { mode: "other", text: "~~~\n@Nova\n~~~" }],
      ["q2", { mode: "option", option: "Yes", text: "" }],
    ]);
    const formatted = formatBatchPollReply(polls, drafts);
    expect(formatted?.body).toBe("1.\n   ~~~\n   @Nova\n   ~~~\n\n2. Yes");
    const mentionAt = formatted!.body.indexOf("@Nova");
    expect(
      codeRanges(formatted!.body).some(([start, end]) => start <= mentionAt && mentionAt < end),
    ).toBe(true);
  });

  it("closes an unmatched fence before later answers so later mentions still wake agents", () => {
    const polls = [
      pollItem("q1", "1. Snippet?", ["A", "B"]),
      pollItem("q2", "2. Follow-up?", ["Yes", "No"]),
    ];
    const drafts = new Map<string, BatchPollDraft>([
      ["q1", { mode: "other", text: "~~~\n@Codex" }],
      ["q2", { mode: "other", text: "Ask @Nova" }],
    ]);
    const formatted = formatBatchPollReply(polls, drafts);
    expect(formatted?.body).toBe("1.\n   ~~~\n   @Codex\n   ~~~\n\n2. Ask @Nova");
    const settings = {
      agents: {
        nova: {
          name: "Nova",
          hue: "indigo" as const,
          launch: { command: "echo" },
          changesFiles: true,
          enabled: true,
          timeoutMinutes: 30,
        },
        codex: {
          name: "Codex",
          hue: "amber" as const,
          launch: { command: "echo" },
          changesFiles: true,
          enabled: true,
          timeoutMinutes: 30,
        },
      },
    };
    expect(agentIdsToWake(settings, formatted!.body, null)).toEqual(["nova"]);
  });

  it("indents fenced answers by the full numbered prefix width so item 10 keeps its code block inside the list item", () => {
    const polls = Array.from({ length: 10 }, (_, index) =>
      pollItem(`q${index + 1}`, `${index + 1}. Question?`, ["Yes", "No"]),
    );
    const drafts = new Map<string, BatchPollDraft>([
      ["q10", { mode: "other", text: "~~~\n @Nova\n ~~~" }],
    ]);
    const formatted = formatBatchPollReply(polls, drafts);
    expect(formatted?.body).toBe("10.\n    ~~~\n     @Nova\n     ~~~");
    const parsed = parseChatMarkdown(formatted!.body, []);
    const topElements = parsed.tree.children.filter((node) => node.type === "element");
    expect(topElements.map((node) => node.tagName)).toEqual(["ol"]);
    const listItem = topElements[0]!.children.find(
      (node) => node.type === "element" && node.tagName === "li",
    );
    expect(
      listItem?.type === "element" &&
        listItem.children.some((node) => node.type === "element" && node.tagName === "pre"),
    ).toBe(true);
    const settings = {
      agents: {
        nova: {
          name: "Nova",
          hue: "indigo" as const,
          launch: { command: "echo" },
          changesFiles: true,
          enabled: true,
          timeoutMinutes: 30,
        },
      },
    };
    expect(agentIdsToWake(settings, formatted!.body, null)).toEqual([]);
  });

  it("does not append a closing fence for triple-backtick inline code or four-space-indented markers", () => {
    const polls = [
      pollItem("q1", "1. First?", ["A", "B"]),
      pollItem("q2", "2. Second?", ["C", "D"]),
      pollItem("q3", "3. Third?", ["E", "F"]),
    ];
    const drafts = new Map<string, BatchPollDraft>([
      ["q1", { mode: "other", text: "Look:\n```inline```" }],
      ["q2", { mode: "other", text: "Example:\n\n    ~~~" }],
      ["q3", { mode: "other", text: "```inline```" }],
    ]);
    const formatted = formatBatchPollReply(polls, drafts);
    expect(formatted?.body).toBe(
      "1. Look:\n   ```inline```\n\n2. Example:\n\n       ~~~\n\n3. ```inline```",
    );
    const parsed = parseChatMarkdown(formatted!.body, []);
    const preCount = (node: unknown): number => {
      if (!node || typeof node !== "object") return 0;
      const elem = node as { type?: string; tagName?: string; children?: unknown[] };
      const self = elem.type === "element" && elem.tagName === "pre" ? 1 : 0;
      return self + (elem.children?.reduce<number>((sum, child) => sum + preCount(child), 0) ?? 0);
    };
    expect(preCount(parsed.tree)).toBe(1);
  });
});

describe("MultiPollDock", () => {
  function Harness(props: {
    items: readonly BatchPollItem[];
    extraMessages?: readonly ChatMessageRecord[];
    onSubmit?: () => void;
    onDecline?: () => void;
    onOuterEscape?: () => void;
  }) {
    const messages = [
      ...props.items.map((item) => item.message),
      ...(props.extraMessages ?? []),
    ].sort((a, b) => a.createdAtMs - b.createdAtMs);
    const decisionsByMessage = new Map(props.items.map((item) => [item.message.id, item.decision]));
    const batch = useBatchPolls({
      resetKey: "ws:ch",
      messages,
      decisionsByMessage,
    });
    return (
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape") props.onOuterEscape?.();
        }}
      >
        <MultiPollDock
          testIdPrefix="chats-lane"
          inset="stream"
          polls={batch.polls}
          drafts={batch.drafts}
          activeMessageId={batch.activeId}
          collapsed={batch.collapsed}
          sending={false}
          onSelectPage={batch.setActiveId}
          onCollapsedChange={batch.setCollapsed}
          onPickOption={batch.pickOption}
          onSelectOther={batch.selectOther}
          onTextChange={batch.changeText}
          onSubmit={props.onSubmit ?? vi.fn()}
          onDecline={props.onDecline ?? vi.fn()}
        />
      </div>
    );
  }

  it("shows full multi-line prompts, keeps keyboard focus across auto-advance, validates blank custom answers, and supports Escape collapse", () => {
    const onSubmit = vi.fn();
    const onDecline = vi.fn();
    const onOuterEscape = vi.fn();
    const items = [
      pollItem("q1", "1. Scope?\nMore detail on line 2.", ["A", "B"], { createdAtMs: 1 }),
      pollItem("q2", "2. Data?\nAlso, what feels unpleasant?", ["Synced", "Local"], {
        createdAtMs: 2,
      }),
    ];
    render(
      <Harness
        items={items}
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

    // Pressing "1" inside PollOptions picks Q1 once, advances to Q2, and moves focus to Q2's first choice.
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
    const secondPageFirstChoice = screen.getAllByTestId("chats-lane-multi-poll-option")[0]!;
    expect(document.activeElement).toBe(secondPageFirstChoice);

    // Pressing "1" again on the newly focused element immediately answers Q2 without losing keyboard focus.
    fireEvent.keyDown(document.activeElement!, { key: "1" });
    expect(screen.getByTestId("chats-lane-multi-poll-progress").textContent).toBe(
      "2 of 2 answered",
    );

    // Key "3" selects "Your own answer" (options.length + 1) and focuses the textarea.
    fireEvent.keyDown(document.activeElement!, { key: "3" });
    expect(screen.getByTestId("chats-lane-multi-poll-other").dataset.chosen).toBe("true");

    // Submitting with blank custom answer shows inline error instead of sending.
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-submit"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId("chats-lane-multi-poll-error").textContent).toBe(
      "Write an answer or pick a choice.",
    );

    // Picking a preset choice after a blank-other error clears the error without yanking focus into the note textarea.
    const secondChoice = screen.getAllByTestId("chats-lane-multi-poll-option")[1]!;
    secondChoice.focus();
    fireEvent.click(secondChoice);
    expect(screen.queryByTestId("chats-lane-multi-poll-error")).toBeNull();
    expect(document.activeElement).not.toBe(screen.getByTestId("chats-lane-multi-poll-note"));

    // Selecting "Your own answer" twice while blank toggles it off cleanly; re-selecting lets the user type and submit.
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-other"));
    expect(screen.getByTestId("chats-lane-multi-poll-other").dataset.chosen).toBe("true");
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-other"));
    expect(screen.getByTestId("chats-lane-multi-poll-other").dataset.chosen).toBe("false");
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-other"));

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

  it("keeps active batch drafts when a human message arrives mid-answer or another thread gets a poll, and shows Send when no unanswered questions remain ahead", () => {
    const initial = [
      pollItem("q1", "1. Scope?", ["A", "B"], { threadId: "thread-1", createdAtMs: 1 }),
      pollItem("q2", "2. Look?", ["Wallet", "Fresh"], { threadId: "thread-1", createdAtMs: 2 }),
      pollItem("q3", "3. Data?", ["Synced", "Local"], { threadId: "thread-1", createdAtMs: 3 }),
    ];
    const { rerender } = render(<Harness items={initial} />);
    // Skip Q1 and Q2, answer Q3 (which wraps focus to Q1), then go to Q2: no unanswered questions remain ahead so footer shows Send.
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-next"));
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-next"));
    fireEvent.click(screen.getByRole("button", { name: "Synced" }));
    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("1 of 3");
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-next"));
    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("2 of 3");
    expect(screen.getByTestId("chats-lane-multi-poll-submit").textContent).toBe("Send answer");

    // Another human message (e.g. a teammate in a Group or clarifying chat) plus a poll in another thread keep the active batch & draft intact.
    const teammateMessage = message({
      id: "h-mid",
      threadId: "thread-1",
      body: "Wait, what about offline mode?",
      authorKind: "human",
      createdAtMs: 4,
    });
    const otherThreadPoll = pollItem("q4", "4. Other device?", ["Yes", "No"], {
      threadId: "thread-2",
      createdAtMs: 5,
    });
    const laterSameThreadPoll = pollItem("q5", "5. Next turn?", ["Yes", "No"], {
      threadId: "thread-1",
      createdAtMs: 6,
    });
    rerender(
      <Harness
        items={[...initial, otherThreadPoll, laterSameThreadPoll]}
        extraMessages={[teammateMessage]}
      />,
    );
    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("2 of 3");
    expect(screen.getByTestId("chats-lane-multi-poll-progress").textContent).toBe(
      "1 of 3 answered",
    );
    expect(screen.getByTestId("chats-lane-multi-poll-prompt").textContent).toBe("2. Look?");

    // Changing question resets the dock body's scroll offset so the next prompt starts at the top.
    const body = screen.getByTestId("chats-lane-multi-poll-body");
    body.scrollTop = 400;
    fireEvent.click(screen.getByTestId("chats-lane-multi-poll-back"));
    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("1 of 3");
    expect(body.scrollTop).toBe(0);
  });

  it("re-anchors a newer batch in the same thread after earlier polls are deleted so a later human message keeps it open", () => {
    const oldBatch = [
      pollItem("q1", "1. Old A?", ["A", "B"], { threadId: "thread-1", createdAtMs: 1 }),
      pollItem("q2", "2. Old B?", ["C", "D"], { threadId: "thread-1", createdAtMs: 2 }),
    ];
    const h1 = message({
      id: "h1",
      threadId: "thread-1",
      body: "Moving on",
      authorKind: "human",
      createdAtMs: 3,
    });
    const newBatch = [
      pollItem("q3", "3. New A?", ["X", "Y"], { threadId: "thread-1", createdAtMs: 4 }),
      pollItem("q4", "4. New B?", ["M", "N"], { threadId: "thread-1", createdAtMs: 5 }),
    ];
    const { rerender } = render(<Harness items={oldBatch} />);
    expect(screen.getByTestId("chats-lane-multi-poll-prompt").textContent).toBe("1. Old A?");

    // Moderator deletes q1 and q2 while q3 and q4 exist after h1 in the same thread.
    const deletedOld = oldBatch.map((item) => ({
      ...item,
      message: { ...item.message, deletedAtMs: 6 },
    }));
    rerender(<Harness items={[...deletedOld, ...newBatch]} extraMessages={[h1]} />);
    expect(screen.getByTestId("chats-lane-multi-poll-prompt").textContent).toBe("3. New A?");

    // User stages q3, then another human message arrives: newer batch must keep its own anchor and stay open.
    fireEvent.click(screen.getByRole("button", { name: "X" }));
    expect(screen.getByTestId("chats-lane-multi-poll-progress").textContent).toBe(
      "1 of 2 answered",
    );
    const h2 = message({
      id: "h2",
      threadId: "thread-1",
      body: "Quick note",
      authorKind: "human",
      createdAtMs: 7,
    });
    rerender(<Harness items={[...deletedOld, ...newBatch]} extraMessages={[h1, h2]} />);
    expect(screen.getByTestId("chats-lane-multi-poll")).toBeTruthy();
    expect(screen.getByTestId("chats-lane-multi-poll-step").textContent).toBe("2 of 2");
    expect(screen.getByTestId("chats-lane-multi-poll-progress").textContent).toBe(
      "1 of 2 answered",
    );
    expect(screen.getByTestId("chats-lane-multi-poll-prompt").textContent).toBe("4. New B?");
  });
});
