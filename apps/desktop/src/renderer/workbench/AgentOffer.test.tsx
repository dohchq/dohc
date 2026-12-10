// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatDispatchStateForThreadResult } from "../../ipc/bridgeContract";
import type { AgentAddressedOffer, AgentOfferState } from "../offers/agentAddressed";
import { AgentOffer, NEW_CONVERSATION, useAgentOffer } from "./AgentOffer";
import type { AgentSetupSummary } from "./ChatsView";
import { MentionComposer } from "./MentionComposer";

// Counts the offer's renders: in a stream composer only the offer draws an avatar.
vi.mock("./ChatAvatar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ChatAvatar")>();
  return { ...actual, ChatAvatar: vi.fn(actual.ChatAvatar) };
});

const candidates = [
  {
    id: "agent:default",
    kind: "agent" as const,
    handle: "Nova",
    label: "Nova",
    description: "your agent",
  },
  { id: "user:you", kind: "user" as const, handle: "you", label: "You", description: "you" },
];
const ready: AgentSetupSummary = {
  workspaceId: "ws-a",
  agentName: "Nova",
  runnerConfigured: true,
  runnerEnabled: true,
  agentRunActive: false,
  agents: [{ id: "default", name: "Nova", enabled: true }],
};

function Composer(props: {
  scope?: string;
  workspaceId?: string;
  setup?: AgentSetupSummary;
  dispatch?: ChatDispatchStateForThreadResult | null;
}) {
  const [value, setValue] = useState("");
  const { offer, onRosterPick, scope } = useAgentOffer({
    workspaceId: props.workspaceId ?? "ws-a",
    scope: props.scope ?? "ws-a:thread:one",
    setup: props.setup ?? ready,
    dispatch: props.dispatch === undefined ? NEW_CONVERSATION : props.dispatch,
    reach: "C:\\work\\trip-planner",
  });
  return (
    <MentionComposer
      testIdPrefix="chats"
      composerId="chats-composer"
      value={value}
      sending={false}
      placeholder="Write a comment…"
      sendLabel="Send message"
      candidates={candidates}
      onChange={setValue}
      onSend={() => setValue("")}
      onRosterPick={onRosterPick}
      rosterScope={scope}
      agentOffer={offer}
    />
  );
}

async function pickAgent(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByTestId("chats-composer"), "@No");
  await user.click(screen.getAllByTestId("chats-mention-option")[0]!);
}

function offer(state: AgentOfferState, working = state === "working"): AgentAddressedOffer {
  return {
    kind: "agent-addressed",
    agent: candidates[0]!,
    presentation: { group: "", hue: null, self: false },
    state,
    working,
    reach: "C:\\work\\trip-planner",
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the agent offer", () => {
  it.each([
    ["runs", "Runs when you send", "reaches trip-planner", "run"],
    ["working", "Runs after the current run", "reaches trip-planner", "working"],
    ["paused", "Replies paused. Runs after Resume.", "reaches trip-planner", null],
    ["unknown", null, "Reaches trip-planner", null],
  ] as const)("%s says %j", (state, words, reach, mark) => {
    render(<AgentOffer offer={offer(state)} />);
    const node = screen.getByTestId("composer-agent-offer");
    expect(node.dataset.state).toBe(state);
    expect(screen.queryByTestId("composer-agent-offer-words")?.textContent ?? null).toBe(words);
    expect(screen.queryByTestId("composer-agent-offer-reach")?.textContent ?? null).toBe(reach);
    const run = screen.queryByTestId("composer-agent-offer-run");
    expect(run ? (run.className.includes("bg-agent") ? "working" : "run") : null).toBe(mark);
  });

  it("appears on a roster pick and never on a typed @Nova", async () => {
    const user = userEvent.setup();
    render(<Composer />);
    const composer = screen.getByTestId("chats-composer");
    await user.type(composer, "@Nova check it");
    expect(screen.queryByTestId("composer-agent-offer")).toBeNull();
    await user.clear(composer);
    await pickAgent(user);
    expect(screen.getByTestId("composer-agent-offer").dataset.state).toBe("runs");
  });

  it("follows the open conversation's dispatch", async () => {
    const user = userEvent.setup();
    const view = render(<Composer dispatch={null} />);
    await pickAgent(user);
    expect(screen.getByTestId("composer-agent-offer").dataset.state).toBe("unknown");
    view.rerender(
      <Composer
        dispatch={{ liveRunId: null, liveTriggerMessageId: null, pendingCount: 0, paused: true }}
      />,
    );
    expect(screen.getByTestId("composer-agent-offer").dataset.state).toBe("paused");
    view.rerender(
      <Composer
        dispatch={{
          liveRunId: "run-1",
          liveTriggerMessageId: null,
          pendingCount: 0,
          paused: false,
        }}
      />,
    );
    expect(screen.getByTestId("composer-agent-offer").dataset.state).toBe("working");
  });

  it("leaves on a conversation switch and does not come back with the draft", async () => {
    const user = userEvent.setup();
    const view = render(<Composer />);
    await pickAgent(user);
    view.rerender(<Composer scope="ws-a:thread:two" />);
    expect(screen.queryByTestId("composer-agent-offer")).toBeNull();
    view.rerender(<Composer scope="ws-a:thread:one" />);
    expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe("@Nova ");
    expect(screen.queryByTestId("composer-agent-offer")).toBeNull();
  });

  it("never shows runner facts read for another workspace", async () => {
    const user = userEvent.setup();
    render(<Composer workspaceId="ws-b" scope="ws-b:thread:one" />);
    await pickAgent(user);
    expect(screen.queryByTestId("composer-agent-offer")).toBeNull();
  });
});
