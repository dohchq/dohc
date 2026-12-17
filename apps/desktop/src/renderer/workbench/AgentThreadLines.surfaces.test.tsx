// @vitest-environment jsdom
import "../../testing/legendListMock";
import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type { AgentThreadLine } from "../../ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS, type DesktopUserSettings } from "../../settings/userSettings";
import { AgentThreadLinesProvider } from "./AgentThreadLines";
import { RoomLane } from "./ChatLane.testHarness";
import { bridgeMock, channel, emitAgentThreadLines, NOW } from "./chatBridgeMock.testHarness";
import { inMemoryChat } from "./chatThreadView.testHarness";
import { ReactionStoreProvider } from "./reactionStore";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { PendingSendsProvider } from "./pendingSends";

const settings: DesktopUserSettings = {
  ...DEFAULT_USER_SETTINGS,
  agents: {
    nova: {
      name: "Nova",
      hue: "olive",
      thread: { tool: "t3-code", id: "t3-nova" },
      workspaces: ["workspace-a"],
      changesFiles: true,
      enabled: true,
      timeoutMinutes: 30,
    },
  },
};

const inShell = (chat: ReactNode) => (
  <AgentThreadLinesProvider
    workspaceId="workspace-a"
    ready
    settings={settings}
    report={vi.fn()}
    clear={vi.fn()}
  >
    {chat}
  </AgentThreadLinesProvider>
);

const line = (chatThreadId: string, state: AgentThreadLine["state"]): AgentThreadLine => ({
  agentId: "nova",
  chatThreadId,
  questionId: null,
  threadWaiting: false,
  forwardedAtMs: 0,
  state,
  sinceMs: NOW,
});
const push = (lines: AgentThreadLine[]) => act(() => emitAgentThreadLines(lines));

const before = (first: Element, second: Element) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

// A Room's conversation is the one lane on a canvas.
function lane() {
  return inShell(
    <WorkspaceSessionProvider workspaceId="workspace-a">
      <ReactionStoreProvider workspaceId="workspace-a">
        <PendingSendsProvider workspaceId="workspace-a">
          <RoomLane
            workspaceId="workspace-a"
            channel={channel({ type: "chat", kind: "channel" })}
            mentionCandidates={[]}
            onError={vi.fn()}
            revision={0}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>,
  );
}

it("shows the line over the composer of a Room's conversation", async () => {
  const chat = inMemoryChat("workspace-a");
  chat.addThread("thread-1", "channel-1");
  chat.post("thread-1", "message-1", "Old message");
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port });
  render(lane());
  await screen.findByText("Old message");
  push([line("thread-1", "in-line")]);
  const shown = screen.getByTestId("agent-thread-line");
  expect(shown.dataset.state).toBe("in-line");
  expect(before(shown, screen.getByTestId("chats-lane-composer"))).toBe(true);
});
