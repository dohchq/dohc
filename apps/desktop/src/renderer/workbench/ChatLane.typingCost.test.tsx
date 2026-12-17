import "../../testing/legendListMock";
// @vitest-environment jsdom
import { appendFileSync } from "node:fs";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { useAgentOffer } from "./AgentOffer";
import { RoomLane } from "./ChatLane.testHarness";
import { bridgeMock, channel } from "./chatBridgeMock.testHarness";
import { inMemoryChat } from "./chatThreadView.testHarness";
import { PendingSendsProvider } from "./pendingSends";
import { ReactionStoreProvider } from "./reactionStore";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";

// ChatLane calls this hook once per render of its whole body.
vi.mock("./AgentOffer", { spy: true });

// A benchmark run sets POTATO_BENCH_OUT to collect the counts.
function benchRecord(values: Record<string, number>): void {
  const out = process.env.POTATO_BENCH_OUT;
  if (out) appendFileSync(out, `${JSON.stringify({ test: "lane-typing", ...values })}\n`);
}

describe("Room conversation typing", () => {
  it("renders the composer, not the lane, per keystroke", async () => {
    const user = userEvent.setup();
    const chat = inMemoryChat("workspace-a");
    chat.addThread("thread-1", "channel-1");
    chat.post("thread-1", "message-1", "Old message");
    vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port });
    render(
      <WorkspaceSessionProvider workspaceId="workspace-a">
        <ReactionStoreProvider workspaceId="workspace-a">
          <PendingSendsProvider workspaceId="workspace-a">
            <RoomLane
              workspaceId="workspace-a"
              channel={channel({ id: "channel-1", type: "chat", kind: "channel" })}
              mentionCandidates={[]}
              onError={vi.fn()}
              revision={0}
              dispatchPaused={false}
            />
          </PendingSendsProvider>
        </ReactionStoreProvider>
      </WorkspaceSessionProvider>,
    );
    const composer = (await screen.findByTestId("chats-lane-composer")) as HTMLTextAreaElement;
    await screen.findByText("Old message");
    await waitFor(() => expect(chat.calls("markChatThreadRead")).not.toEqual([]));
    const before = vi.mocked(useAgentOffer).mock.calls.length;
    await user.type(composer, "a".repeat(50));
    expect(composer.value).toBe("a".repeat(50));
    const laneRenders = vi.mocked(useAgentOffer).mock.calls.length - before;
    benchRecord({ chatLaneRendersPer50Keystrokes: laneRenders });
    expect(laneRenders).toBe(0);
  });
});
