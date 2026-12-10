// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MentionComposer } from "./MentionComposer";
import type { MentionCandidate } from "@dohc/workspace-contracts/chat-mentions";
import type { WorkspaceHeadingRecord } from "../../ipc/bridgeContract";
import { useState, type ReactNode } from "react";

const candidates: MentionCandidate[] = [
  {
    id: "agent:default",
    kind: "agent",
    handle: "agent",
    label: "Your agent",
    description: "your agent",
  },
  { id: "user:you", kind: "user", handle: "you", label: "You", description: "you" },
];

function Harness(props: {
  fileCandidates?: { path: string; label: string; readPath?: string }[];
  onSend?: () => void;
  onRosterPick?: (pick: import("../offers/agentAddressed").AgentRosterPick | null) => void;
  onEscape?: () => void;
  loadFileHeadings?: (path: string) => Promise<readonly WorkspaceHeadingRecord[]>;
  above?: ReactNode;
}) {
  const [value, setValue] = useState("");
  return (
    <MentionComposer
      testIdPrefix="chats"
      composerId="chats-composer"
      value={value}
      sending={false}
      placeholder="Write a message…"
      sendLabel="Send message"
      candidates={candidates}
      fileCandidates={props.fileCandidates ?? [{ path: "docs/plan.md", label: "Plan" }]}
      {...(props.loadFileHeadings ? { loadFileHeadings: props.loadFileHeadings } : {})}
      onRosterPick={props.onRosterPick}
      onChange={setValue}
      onSend={props.onSend ?? (() => {})}
      {...(props.onEscape ? { onEscape: props.onEscape } : {})}
      above={props.above}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MentionComposer autocomplete", () => {
  it("opens the roster when the caret enters an @-token and filters by query", async () => {
    render(<Harness />);
    const composer = screen.getByTestId("chats-composer");
    await userEvent.type(composer, "hey @");
    const menu = await screen.findByTestId("chats-mention-menu");
    const options = within(menu).getAllByTestId("chats-mention-option");
    expect(options.map((el) => el.getAttribute("data-candidate-id"))).toEqual([
      "agent:default",
      "user:you",
    ]);

    await userEvent.type(composer, "gent");
    expect(
      within(screen.getByTestId("chats-mention-menu"))
        .getAllByTestId("chats-mention-option")
        .map((el) => el.getAttribute("data-candidate-id")),
    ).toEqual(["agent:default"]);
  });

  it("completes with Enter and does not send while the menu is open", async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await userEvent.type(composer, "hey @ag");
    await screen.findByTestId("chats-mention-menu");
    await userEvent.keyboard("{Enter}");
    expect(composer.value).toBe("hey @agent ");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chats-mention-menu")).toBeNull();
  });

  it("does not accept a candidate or send on Enter while IME composing (menu open)", async () => {
    const onSend = vi.fn();
    render(<Harness onSend={onSend} />);
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await userEvent.type(composer, "hey @ag");
    await screen.findByTestId("chats-mention-menu");
    // Enter fired mid-composition (isComposing) must be a no-op: the composed
    // characters are being confirmed, not a mention accept or a send.
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    expect(composer.value).toBe("hey @ag");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("chats-mention-menu")).not.toBeNull();
  });

  it("links a joined Group's file by the Group's path and reads headings from this workspace's copy", async () => {
    const load = vi.fn(() =>
      Promise.resolve([{ text: "Scope", anchor: "scope", line: 3, level: 2, occurrence: 0 }]),
    );
    render(
      <Harness
        fileCandidates={[
          { path: "team/plan.md", label: "Plan", readPath: "shared-with-me/ana/team/plan.md" },
        ]}
        loadFileHeadings={load}
      />,
    );
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await userEvent.type(composer, "@plan");
    await userEvent.click(await screen.findByTestId("chats-file-mention-option"));
    await userEvent.click(await screen.findByTestId("chats-file-mention-heading"));
    expect(load.mock.calls).toEqual([["shared-with-me/ana/team/plan.md"]]);
    expect(composer.value).toContain("@[team/plan.md#scope]");
    expect(composer.value).not.toContain("shared-with-me");
  });
});

describe("agent pick continuity", () => {
  it("keeps the picked agent when a person is picked, and clears it when the agent mention is removed", async () => {
    const onRosterPick = vi.fn();
    const user = userEvent.setup();
    render(<Harness onRosterPick={onRosterPick} />);
    const composer = screen.getByTestId("chats-composer") as HTMLTextAreaElement;
    await user.type(composer, "@ag");
    await user.click(screen.getAllByTestId("chats-mention-option")[0]!);
    await user.type(composer, "and @yo");
    await user.click(
      screen
        .getAllByTestId("chats-mention-option")
        .find((option) => option.getAttribute("data-candidate-id") === "user:you")!,
    );
    expect(composer.value).toBe("@agent and @you ");
    expect(onRosterPick).toHaveBeenLastCalledWith({ candidate: candidates[0], from: 0, to: 6 });
    composer.focus();
    composer.setSelectionRange(0, 7);
    await user.keyboard("{Backspace}");
    expect(onRosterPick).toHaveBeenLastCalledWith(null);
  });
});
