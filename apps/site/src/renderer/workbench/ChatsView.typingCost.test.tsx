import "../../../../desktop/src/testing/legendListMock";
// @vitest-environment jsdom
import { appendFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vitest";
import { useChatDispatchPaused } from "../../../../desktop/src/renderer/useChatDispatchPaused";
import { ChatsView, thread, message, bridgeMock } from "./ChatsView.testHarness";

// ChatsView calls this hook once per render of its whole body.
vi.mock("../../../../desktop/src/renderer/useChatDispatchPaused", { spy: true });

// A benchmark run sets POTATO_BENCH_OUT to collect the counts.
function benchRecord(values: Record<string, number>): void {
  const out = process.env.POTATO_BENCH_OUT;
  if (out) appendFileSync(out, `${JSON.stringify({ test: "chat-typing", ...values })}\n`);
}

describe("thread composer typing", () => {
  it("renders the composer, not the whole view, per keystroke", async () => {
    const user = userEvent.setup();
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread({ messageCount: 2 })] });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [message(), message({ id: "message-2", parentMessageId: "message-1" })],
    });
    const commits = { count: 0, ms: 0 };
    render(
      <Profiler
        id="chats"
        onRender={(_id, _phase, actualDuration) => {
          commits.count += 1;
          commits.ms += actualDuration;
        }}
      >
        <ChatsView workspaceId="workspace-a" onOpenFileChat={vi.fn()} onError={vi.fn()} />
      </Profiler>,
    );
    await user.click(await screen.findByTestId("chats-channel"));
    await user.click(await screen.findByTestId("chats-post-card"));
    await screen.findByTestId("chats-thread-view");
    await screen.findAllByTestId("chats-message");

    const before = { ...commits };
    const viewRenders = vi.mocked(useChatDispatchPaused).mock.calls.length;
    const text = "a".repeat(50);
    await user.type(screen.getByTestId("chats-composer"), text);
    expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe(text);
    const chatsViewRenders = vi.mocked(useChatDispatchPaused).mock.calls.length - viewRenders;
    benchRecord({
      chatsViewRendersPer50Keystrokes: chatsViewRenders,
      commitsPer50Keystrokes: commits.count - before.count,
      renderMsPer50Keystrokes: Math.round(commits.ms - before.ms),
    });
    expect(chatsViewRenders).toBe(0);
  });
});
