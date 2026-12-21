// @vitest-environment jsdom
import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import { bridgeMock } from "../workbench/chatBridgeMock.testHarness";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { SharedRoomPanel, useSharedRoomDraft, type LinkedRoom } from "./SharedRoomPanel";

const VIEW = "view-1";
const atView: LinkedRoom = {
  roomShareId: "room-share",
  fileShareId: "canvas-share",
  ownerWorkspaceId: `share-source:v1:${"a".repeat(64)}`,
  channelWireId: "room-wire",
  granterUserId: "owner",
  recipientUserId: "ben",
  access: "read-only",
  grant: { grantId: "room-grant", generation: 1 },
};
const atComment: LinkedRoom = { ...atView, access: "read-write" };
let chat = inMemoryChat(VIEW);

function panel(room: LinkedRoom, extra: Partial<Parameters<typeof SharedRoomPanel>[0]> = {}) {
  return (
    <WorkspaceSessionProvider workspaceId={VIEW}>
      <ReactionStoreProvider workspaceId={VIEW}>
        <PendingSendsProvider workspaceId={VIEW}>
          <SharedRoomPanel viewWorkspaceId={VIEW} room={room} onError={vi.fn()} {...extra} />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}
const composer = () => screen.queryByTestId<HTMLTextAreaElement>("chats-lane-composer");

beforeEach(() => {
  localStorage.clear();
  chat = inMemoryChat(VIEW);
  // This device's copy of the Room, pulled under its chat grant.
  chat.addChannel("room-wire", { name: "Print fair" });
  chat.addThread("earlier", "room-wire");
  chat.post("earlier", "m1", "Stock is low on prints");
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port });
});

it("shows the Room's history at View and says why it can't post", async () => {
  render(panel(atView));
  await screen.findByText("Stock is low on prints");
  expect(screen.getByTestId("chats-lane-read-only").textContent).toBe(
    "You can read this Room. Posting needs Comment or Edit on the canvas.",
  );
  expect(composer()).toBeNull();
  expect(chat.calls("startChannelThread")).toEqual([]);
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

it("says an empty Room has no messages at View, and invites a post at Comment", async () => {
  chat.addChannel("empty-wire");
  const view = render(panel({ ...atView, channelWireId: "empty-wire" }));
  await screen.findByText("No messages in this Room yet");
  view.unmount();
  render(panel({ ...atComment, channelWireId: "empty-wire" }));
  await screen.findByText("Send a message to the Room");
});

it("says the Room can't be shown when this device has no copy of it", async () => {
  render(panel({ ...atComment, channelWireId: "another-wire" }));
  await screen.findByText("This Room can't be shown right now.");
  expect(composer()).toBeNull();
});

it("hands a message to the person's own agent and reveals the Room for the answer", async () => {
  const onAskAgent = vi.fn();
  render(panel(atView, { onAskAgent }));
  await screen.findByText("Stock is low on prints");
  fireEvent.click(screen.getByRole("button", { name: "Ask my agent" }));
  expect(onAskAgent).toHaveBeenCalledWith(
    expect.objectContaining({ id: "m1", body: "Stock is low on prints" }),
    expect.any(Function),
  );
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
