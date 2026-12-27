// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessageRecord, SharedRoom } from "../../ipc/bridgeContract";
import { splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import { bridgeMock } from "../workbench/chatBridgeMock.testHarness";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { SharedRoomPanel, useSharedRoomDraft } from "./SharedRoomPanel";

// The card reads its Collection's change file; here only whether it may act shows.
vi.mock("../workbench/CollectionChangeCard", () => ({
  CollectionChangeCard: (props: { locked: boolean }) => (
    <div data-testid="change-card" data-locked={String(props.locked)} />
  ),
}));

const VIEW = "view-1";
const atView: SharedRoom = {
  roomShareId: "room-share",
  channelWireId: "room-wire",
  recipientUserId: "ben",
  access: "read-only",
};
const atComment: SharedRoom = { ...atView, access: "read-write" };
let chat = inMemoryChat(VIEW);
let onError = vi.fn();

function panel(room: SharedRoom) {
  return (
    <WorkspaceSessionProvider workspaceId={VIEW}>
      <ReactionStoreProvider workspaceId={VIEW}>
        <PendingSendsProvider workspaceId={VIEW}>
          <SharedRoomPanel
            folder="canvas-fair"
            viewWorkspaceId={VIEW}
            room={room}
            onError={onError}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}
const composer = () => screen.queryByTestId<HTMLTextAreaElement>("chats-lane-composer");
afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  localStorage.clear();
  chat = inMemoryChat(VIEW);
  onError = vi.fn();
  // This device's copy of the Room, pulled under its chat grant.
  chat.addChannel("room-wire", { name: "Print fair" });
  chat.addThread("earlier", "room-wire");
  chat.post("earlier", "m1", "Stock is low on prints");
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port });
});

it("posts in the Room's channel at Comment or Edit", async () => {
  render(panel(atComment));
  await screen.findByText("Stock is low on prints");
  expect(screen.queryByTestId("chats-lane-read-only")).toBeNull();
  fireEvent.change(composer()!, { target: { value: "Two more boxes are on the way" } });
  fireEvent.keyDown(composer()!, { key: "Enter" });
  await waitFor(() => expect(chat.calls("sendChatMessage")).toHaveLength(1));
  expect(chat.calls("sendChatMessage")[0]).toMatchObject({
    workspaceId: VIEW,
    threadId: "earlier",
    body: "Two more boxes are on the way",
  });
});

it("lets no one at View answer a poll or question, act on a Collection change, or react", async () => {
  chat.ask("earlier", "m1", ["Ship it", "Hold"]);
  const change = chat.post("earlier", "m2", "Add the new prices");
  change.attachments = [
    {
      attachmentId: "change",
      threadId: "earlier",
      messageId: "m2",
      targetKind: "file",
      pathHint: "Shop/changes/0b5f3a2c-1111-4222-8333-444455556666.json",
      createdAtMs: 1,
    },
  ];
  chat.ask("earlier", "m2");
  chat.post("earlier", "m3", "Can you check the totals?");
  chat.ask("earlier", "m3");
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    listChatReactions: async () => ({
      viewerAuthorId: "viewer",
      reactions: [
        {
          reactionId: "r1",
          threadId: "earlier",
          messageId: "m1",
          emoji: "👍",
          authorId: "owner",
          authorKind: "human",
          authorDisplayName: "Ana",
        },
      ],
    }),
  });
  render(panel(atView));
  await screen.findByText("Can you check the totals?");
  const options = await screen.findAllByTestId("chats-lane-poll-option");
  expect(options.map((option) => (option as HTMLButtonElement).disabled)).toEqual([true, true]);
  expect(screen.queryByTestId("chats-lane-decision-resolve")).toBeNull();
  expect(screen.getByTestId("change-card").dataset.locked).toBe("true");
  const pill = await screen.findByTestId("chats-lane-reaction-pill");
  expect((pill as HTMLButtonElement).disabled).toBe(true);
  for (const add of screen.queryAllByTestId("chats-lane-add-reaction"))
    expect((add as HTMLButtonElement).disabled).toBe(true);
});

it("shows no unsent answer at View, and drops it once the question is answered", async () => {
  chat.ask("earlier", "m1", ["Ship it", "Hold"]);
  const first = render(panel(atComment));
  fireEvent.click(await screen.findByRole("button", { name: /Hold/ }));
  expect(Object.keys(localStorage)).toHaveLength(1);
  first.unmount();

  const second = render(panel(atView));
  const hold = await screen.findByRole("button", { name: /Hold/ });
  expect(hold.dataset.chosen).not.toBe("true");
  expect(Object.keys(localStorage)).toHaveLength(1);
  second.unmount();

  chat.settle("earlier", "m1", "elsewhere", "Ship it");
  render(panel(atView));
  await screen.findByTestId("chats-lane-decision-resolved");
  await waitFor(() => expect(localStorage).toHaveLength(0));
});

it("reports another failed notice retry even after the Room closes", async () => {
  chat.post("earlier", "held", "Held post").delivery = "not-sent";
  const sendSharedRoomPosts = vi
    .fn()
    .mockRejectedValueOnce(new Error("Offline"))
    .mockRejectedValueOnce(new Error("Still offline"));
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port, sendSharedRoomPosts });
  const view = render(panel(atComment));
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
  const retry = onError.mock.calls[0]![2] as () => void;
  view.unmount();
  retry();
  await waitFor(() =>
    expect(onError).toHaveBeenLastCalledWith(
      "dohc could not send your post.",
      expect.objectContaining({ message: "Still offline" }),
      expect.any(Function),
    ),
  );
  expect(sendSharedRoomPosts).toHaveBeenLastCalledWith({ workspaceId: VIEW });
});

it("shows this person's own posts as waiting to send or not sent, and sends them on Try again", async () => {
  const mine = (id: string, delivery: ChatMessageRecord["delivery"]) =>
    Object.assign(chat.post("earlier", id, `Post ${id}`), { delivery });
  mine("sending", "waiting");
  mine("held", "unanswered");
  mine("failed", "not-sent");
  mine("kept", "withheld");
  const sendSharedRoomPosts = vi.fn(async () => undefined);
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port, sendSharedRoomPosts });
  render(panel(atComment));
  await screen.findByText("Post kept");
  const line = (testId: string) => screen.getByTestId(testId).textContent;
  // Only a post the relay may hold offers Try again. One whose send is still
  // running only waits.
  const waiting = screen.getAllByTestId("shared-room-post-waiting");
  expect(waiting.map((row) => row.textContent)).toEqual([
    "Waiting to send",
    "Waiting to sendTry again",
  ]);
  expect(line("shared-room-post-not-sent")).toContain("Not sent");
  expect(line("shared-room-post-withheld")).toBe(
    "Not sent. The Room wasn't taking your posts when dohc tried to send it.",
  );
  // A post the relay may hold can be tried again; one set aside for good has
  // nothing to try again.
  const tryAgain = (row: HTMLElement) => within(row).getByRole("button", { name: "Try again" });
  expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(2);
  fireEvent.click(tryAgain(waiting[1]!));
  await waitFor(() => expect(sendSharedRoomPosts).toHaveBeenCalledWith({ workspaceId: VIEW }));
  expect(onError).not.toHaveBeenCalled();

  sendSharedRoomPosts.mockRejectedValueOnce(new Error("dohc can't reach the server"));
  fireEvent.click(tryAgain(screen.getByTestId("shared-room-post-not-sent")));
  await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
  const [words, cause, retry] = onError.mock.calls[0]!;
  expect([words, (cause as Error).message]).toEqual([
    "dohc could not send your post.",
    "dohc can't reach the server",
  ]);
  (retry as () => void)();
  await waitFor(() => expect(sendSharedRoomPosts).toHaveBeenCalledTimes(3));
});

it.each([
  { room: atView, action: "copy" },
  { room: atComment, action: "add" },
])("asks privately and can $action without sending", async ({ room }) => {
  const preparePrivateAsk = vi.fn().mockResolvedValue({
    preview: "Stock is low on prints",
    evidence: "> Stock is low on prints",
    revision: "v1",
    draftKey: "q",
    work: [],
    canEdit: false,
    writableRoomShareId: room.access === "read-write" ? room.roomShareId : undefined,
    agents: [{ id: "nova", name: "Nova" }],
  });
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    preparePrivateAsk,
    askPrivately: vi.fn().mockResolvedValue({ answer: "Check @Nova." }),
  });
  render(panel(room));
  await screen.findByText("Stock is low on prints");
  if (composer()) fireEvent.change(composer()!, { target: { value: "Checking." } });
  fireEvent.click(screen.getByRole("button", { name: "Ask my agent" }));
  const question = await screen.findByRole("textbox", { name: "Question" });
  expect(composer()).toBeNull();
  expect(preparePrivateAsk).toHaveBeenCalledWith({
    workspaceId: VIEW,
    canvasFolder: "canvas-fair",
    origin: { kind: "message", threadId: "earlier", messageId: "m1" },
  });
  fireEvent.change(question, { target: { value: "How many?" } });
  fireEvent.click(screen.getByText("Ask Nova"));
  await screen.findByText("Check @Nova.");
  if (room.access === "read-write") {
    fireEvent.click(screen.getByText("Add to Room draft"));
    await waitFor(() => expect(composer()?.value).toBe("Checking.\n\n> Check @\u2060Nova."));
  } else {
    expect(screen.queryByText("Add to Room draft")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy answer" })).toBeTruthy();
  }
  expect(chat.calls("sendChatMessage")).toEqual([]);
});

it("shakes this person's post when the Room turns it down, and not one shown again later", async () => {
  const mine = (id: string, delivery: ChatMessageRecord["delivery"]) =>
    Object.assign(chat.post("earlier", id, `Post ${id}`), { delivery, authorUserId: "ben" });
  mine("mine", "waiting");
  mine("old", "refused");
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port });
  const shaken = recordShakes();
  const shown = render(panel(atComment));
  await screen.findByText("Post mine");
  expect(shaken).toEqual([]);
  chat.change("earlier", "mine", { delivery: "withheld" });
  act(() => chat.emit({ workspaceId: VIEW, chatChanged: true }));
  await waitFor(() => expect(shaken).toEqual([document.querySelector('[data-message-id="mine"]')]));
  shown.unmount();
  const again = recordShakes();
  render(panel(atComment));
  await screen.findByText("Post mine");
  expect(again).toEqual([]);
});

it("keeps the unfinished reply when Add returns to the main draft with storage full", async () => {
  chat.post("earlier", "m2", "Print eighteen.").parentMessageId = "m1";
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    preparePrivateAsk: vi.fn().mockResolvedValue({
      preview: "Print eighteen.",
      evidence: "> Print eighteen.",
      revision: "v1",
      draftKey: "reply",
      work: [],
      canEdit: false,
      writableRoomShareId: atComment.roomShareId,
      agents: [{ id: "nova", name: "Nova" }],
    }),
    askPrivately: vi.fn().mockResolvedValue({ answer: "Confirmed." }),
  });
  const openThread = async () => {
    fireEvent.click(await screen.findByTestId("chats-lane-thread-summary"));
    return screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer");
  };
  render(panel(atComment));
  await screen.findByText("Stock is low on prints");
  fireEvent.change(composer()!, { target: { value: "Saved post" } });
  const reply = await openThread();
  fireEvent.change(reply, { target: { value: "Saved reply" } });
  fireEvent.keyDown(reply, { key: "Escape" });
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  fireEvent.change(composer()!, { target: { value: "New post" } });
  fireEvent.change(await openThread(), { target: { value: "New reply" } });
  const message = document.querySelector<HTMLElement>('[data-message-id="m2"]')!;
  fireEvent.click(within(message).getByRole("button", { name: "Ask my agent" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Question" }), {
    target: { value: "Check this." },
  });
  fireEvent.click(screen.getByText("Ask Nova"));
  fireEvent.click(await screen.findByText("Add to Room draft"));
  await waitFor(() => expect(composer()?.value).toBe("New post\n\n> Confirmed."));
  const reopened = await openThread();
  expect(reopened.value).toBe("New reply");
  write.mockRestore();
  fireEvent.change(reopened, { target: { value: "Saved again" } });
  fireEvent.keyDown(reopened, { key: "Escape" });
  expect((await openThread()).value).toBe("Saved again");
  expect(chat.calls("sendChatMessage")).toEqual([]);
});

it("keeps no draft at View, and one draft per account, view and Room", () => {
  expect(renderHook(() => useSharedRoomDraft(VIEW, atView)).result.current).toBeNull();
  const draft = renderHook(() => useSharedRoomDraft(VIEW, atComment)).result.current!;
  draft.set("Two more boxes");
  expect(splitComposerDraft(draft.get()).text).toBe("Two more boxes");
  // The same view and Room find the same draft; another Room starts empty.
  const again = renderHook(() => useSharedRoomDraft(VIEW, atComment)).result.current!;
  expect(again.get()).toBe(draft.get());
  // Another Room, another received view, or another account starts empty.
  for (const [view, room] of [
    [VIEW, { ...atComment, roomShareId: "other-room" }],
    ["view-2", atComment],
    [VIEW, { ...atComment, recipientUserId: "someone-else" }],
  ] as const)
    expect(renderHook(() => useSharedRoomDraft(view, room)).result.current!.get()).toBe("");
});
