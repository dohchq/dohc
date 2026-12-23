// @vitest-environment jsdom
import "../../testing/legendListMock";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessageRecord } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { ChatMessageList, type ChatMessageListHandle } from "./chatMessages";
import { MessageDeleteRole, useMessageDelete } from "./messageDelete";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const at = 1_700_000_000_000;
const mine: ChatMessageRecord = {
  presentation: { group: "fixture", hue: null, self: true },
  id: "message-mine",
  threadId: "thread-1",
  authorKind: "human",
  authorDisplayName: "You",
  authorUserId: "user-me",
  body: "My plan",
  createdAtMs: at,
};
const theirs: ChatMessageRecord = {
  ...mine,
  presentation: { group: "fixture", hue: null, self: false },
  id: "message-theirs",
  authorDisplayName: "Sam",
  authorUserId: "user-sam",
  body: "Sam's plan",
  createdAtMs: at + 600_000,
};

type DeleteAsk = { workspaceId: string; threadId: string; messageId: string };

// The bridge's delete: each waits for the test to answer it.
function stubDelete() {
  const deletes: Array<{
    request: DeleteAsk;
    answer: ReturnType<typeof deferred<{ deleted: true }>>;
  }> = [];
  const deleteMessage = vi.fn((request: DeleteAsk) => {
    const answer = deferred<{ deleted: true }>();
    deletes.push({ request, answer });
    return answer.promise;
  });
  vi.stubGlobal("dohcDesktop", { deleteMessage });
  return { deleteMessage, deletes };
}

function Chat(props: { messages: ChatMessageRecord[]; enabled?: boolean }) {
  const remove = useMessageDelete({
    workspaceId: "ws",
    viewerAuthorId: "user-me",
    enabled: props.enabled ?? true,
  });
  return (
    <>
      <ChatMessageList
        testIdPrefix="chat"
        messages={remove.shown(props.messages)}
        loading={false}
        emptyLabel="No messages"
        listRef={createRef<ChatMessageListHandle>()}
        reactionControls={{
          reactions: [
            {
              reactionId: "r1",
              messageId: "message-deleted",
              threadId: "thread-1",
              emoji: "👍",
              authorId: "user-sam",
              authorKind: "human",
              authorDisplayName: "Sam",
            },
          ],
          viewerAuthorId: "user-me",
          onToggle: () => {},
        }}
        rowActions={(message) => remove.action(message, "chat-delete")}
      />
      {remove.dialog}
    </>
  );
}

function renderChat(messages: ChatMessageRecord[], owner = true) {
  return render(
    <MessageDeleteRole owner={owner}>
      <Chat messages={messages} />
    </MessageDeleteRole>,
  );
}

const row = (id: string) =>
  screen.getAllByTestId("chat-message").find((element) => element.dataset.messageId === id)!;
const deleteIn = (id: string) => within(row(id)).queryByTestId("chat-delete");

describe("Delete on a message", () => {
  it("shows the owner Delete on every message, and no one else any", async () => {
    stubDelete();
    renderChat([mine, theirs]);
    expect(deleteIn("message-mine")).not.toBeNull();
    expect(deleteIn("message-theirs")).not.toBeNull();
    cleanup();
    renderChat([mine, theirs], false);
    expect(deleteIn("message-mine")).toBeNull();
    expect(deleteIn("message-theirs")).toBeNull();
  });

  it("asks, shows progress, and closes with the message gone when the relay deletes", async () => {
    const { deletes } = stubDelete();
    renderChat([mine]);
    await waitFor(() => expect(deleteIn("message-mine")).not.toBeNull());
    fireEvent.click(deleteIn("message-mine")!);

    const dialog = screen.getByTestId("message-delete");
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete this message?");
    expect(within(dialog).getByTestId("message-delete-quote").textContent).toBe("My plan");
    expect(dialog.textContent).toContain(
      "This removes the message from this conversation for everyone. You can't undo it. People who already read it may keep a copy.",
    );
    const confirm = screen.getByTestId("message-delete-confirm") as HTMLButtonElement;
    expect(document.activeElement).toBe(confirm);
    // The message stays as it is until the relay answers.
    expect(within(row("message-mine")).getByTestId("chat-message-body").textContent).toContain(
      "My plan",
    );

    fireEvent.click(confirm);
    expect(confirm.textContent).toBe("Deleting…");
    expect(confirm.disabled).toBe(true);
    expect((screen.getByTestId("message-delete-cancel") as HTMLButtonElement).disabled).toBe(true);
    expect(deletes.map((sent) => sent.request)).toEqual([
      { workspaceId: "ws", threadId: "thread-1", messageId: "message-mine" },
    ]);
    // Escape doesn't close it while the delete runs.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByTestId("message-delete")).not.toBeNull();

    deletes[0]!.answer.resolve({ deleted: true });
    await waitFor(() => expect(screen.queryByTestId("message-delete")).toBeNull());
    // Gone at once, without waiting for this copy to pull the delete.
    expect(within(row("message-mine")).getByTestId("chat-message-deleted").textContent).toBe(
      "Message deleted",
    );
    expect(within(row("message-mine")).queryByTestId("chat-message-body")).toBeNull();
  });
});
