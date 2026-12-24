// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatReactionRecord } from "../../ipc/bridgeContract";
import { RoomLane } from "../workbench/ChatLane.testHarness";
import { bridgeMock, channel } from "../workbench/chatBridgeMock.testHarness";
import { useChatThreadView, type ChatThreadView } from "../workbench/chatThreadView";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { PendingSendsProvider, resetPendingSendsForTests } from "../workbench/pendingSends";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";

let test = 0;
let seen: SeenCanvas;
let chat: ReturnType<typeof inMemoryChat>;
let reactions: ChatReactionRecord[];
const setChatReaction = vi.fn();
const reaction = (messageId: string, authorId: string): ChatReactionRecord => ({
  reactionId: `${messageId}-${authorId}`,
  messageId,
  threadId: "t",
  emoji: "👍",
  authorId,
  authorKind: "human",
  authorDisplayName: authorId,
});

beforeEach(() => {
  localStorage.clear();
  resetPendingSendsForTests();
  // A save can come after its test, so each test has its own canvas.
  seen = new SeenCanvas("home", `chat-${(test += 1)}`);
  chat = inMemoryChat("home");
  chat.addThread("t", "c");
  chat.post("t", "m1", "Hello");
  reactions = [];
  setChatReaction.mockReset();
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    listChatReactions: async () => ({ reactions: [...reactions], viewerAuthorId: "viewer" }),
    setChatReaction,
    cloudStatus: async () => ({ settled: true, sessionKey: "session-a" }),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const pass = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const lit = (id = "a") => seen.beat(id) > 0;
const views: Record<string, ChatThreadView> = {};
const onError = vi.fn();
function Lane({ id }: { id: string }) {
  views[id] = useChatThreadView({
    workspaceId: "home",
    scope: { lane: "c", withPosts: false },
    retryWords: "",
    onError,
  });
  return null;
}
async function open(...ids: string[]) {
  const view = render(
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        {ids.map((id) => (
          <SeenWidgetProvider key={id} seen={seen} id={id}>
            <Lane id={id} />
          </SeenWidgetProvider>
        ))}
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>,
  );
  await pass();
  return view;
}
const elsewhere = async (change: () => void) => {
  change();
  chat.emit();
  await pass();
};

it("lights for a message from elsewhere, and not for one that says the same again", async () => {
  await open("a");
  expect(lit()).toBe(false);
  await elsewhere(() => {});
  expect(lit()).toBe(false);
  await elsewhere(() => chat.post("t", "m2", "Hi"));
  expect(lit()).toBe(true);
});

it("lights for a message deleted, a question answered and a reaction from elsewhere", async () => {
  chat.post("t", "m2", "Which?");
  chat.ask("t", "m2", ["Red", "Blue"]);
  await open("a");
  for (const change of [
    () => chat.remove("t", "m1"),
    () => chat.settle("t", "m2", "m1", "Red"),
    () => {
      reactions = [reaction("m2", "sam")];
      // A reaction moves the thread's revision, as a new message does.
      chat.settle("t", "m2", "m1", "Red");
    },
  ]) {
    seen.seen("a");
    expect(lit()).toBe(false);
    await elsewhere(change);
    expect(lit()).toBe(true);
  }
});

it("lights once on the way back for what came while it was closed", async () => {
  const view = await open("a");
  view.unmount();
  chat.post("t", "m2", "Hi");
  // The window was opened again as well.
  seen = new SeenCanvas("home", `chat-${test}`);
  await open("a");
  expect(lit()).toBe(true);
  seen.seen("a");
  await elsewhere(() => {});
  expect(lit()).toBe(false);
});

it("stays quiet for a reply and an answer sent here, and lights the other widget", async () => {
  chat.post("t", "m2", "Which?");
  chat.ask("t", "m2", ["Red", "Blue"]);
  await open("a", "b");
  // The other widget reads the reply before this one hears that it was sent.
  const release = chat.hold("sendChatMessage");
  let sent!: Promise<boolean>;
  act(() => {
    sent = views["a"]!.answer(
      { threadId: "t", body: "Red", resolves: [{ messageId: "m2", chosenOption: "Red" }] },
      { stillOpen: "", unshown: "" },
    );
  });
  await elsewhere(() => {});
  expect(lit("a")).toBe(false);
  expect(lit("b")).toBe(true);
  release();
  await act(async () => void (await sent));
  await pass();
  expect(lit("a")).toBe(false);
  // Its own reply is known now, so what someone does with it shows.
  await elsewhere(() => chat.post("t", "m3", "Thanks"));
  expect(lit("a")).toBe(true);
});

it("keeps a mark still due when this widget sends a message of its own", async () => {
  await open("a");
  await elsewhere(() => chat.post("t", "m2", "Hi"));
  await act(async () => {
    await views["a"]!.answer({ threadId: "t", body: "Hey" }, { stillOpen: "", unshown: "" });
  });
  await pass();
  expect(lit()).toBe(true);
  seen.seen("a");
  await elsewhere(() => {});
  expect(lit()).toBe(false);
});

it("stays quiet for a reaction made here, whether it is saved or refused", async () => {
  await open("a", "b");
  setChatReaction.mockImplementationOnce(async () => {
    reactions = [reaction("m1", "viewer")];
  });
  act(() => views["a"]!.reactions.toggle({ messageId: "m1", emoji: "👍", nextState: "added" }));
  await pass();
  expect(lit("a")).toBe(false);
  expect(lit("b")).toBe(true);
  setChatReaction.mockRejectedValueOnce(new Error("refused"));
  act(() => views["a"]!.reactions.toggle({ messageId: "m1", emoji: "👍", nextState: "removed" }));
  await pass();
  expect(onError).toHaveBeenCalled();
  expect(views["a"]!.reactions.reactions).toHaveLength(1);
  expect(lit("a")).toBe(false);
});

it("stays quiet for a message written in this Room", async () => {
  // Main saves a message under the id it was sent with.
  const send = vi.fn(async (input: { messageId: string; body: string }) => ({
    message: chat.post("t", input.messageId, input.body),
  }));
  vi.stubGlobal("dohcDesktop", { ...window.dohcDesktop, sendChatMessage: send });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        <PendingSendsProvider workspaceId="home">
          <SeenWidgetProvider seen={seen} id="a">
            <RoomLane
              workspaceId="home"
              channel={channel({ id: "c", type: "chat" })}
              mentionCandidates={[]}
              onError={onError}
              revision={0}
            />
          </SeenWidgetProvider>
          <SeenWidgetProvider seen={seen} id="b">
            <Lane id="b" />
          </SeenWidgetProvider>
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>,
  );
  await pass();
  const composer = screen.getByTestId("chats-lane-composer");
  fireEvent.change(composer, { target: { value: "On my way" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  await elsewhere(() => {});
  await pass();
  expect(send).toHaveBeenCalledOnce();
  expect(views["b"]!.shown?.messages.at(-1)?.body).toBe("On my way");
  expect(lit("a")).toBe(false);
  expect(lit("b")).toBe(true);
});

const failed = (runId: string) => ({
  failedRun: { runId, triggerMessageId: "m1", words: "Nova didn't reply.", retryable: true },
});

it("lights for an agent's run that failed, each time, and not for a failure that goes away", async () => {
  await open("a", "b");
  await elsewhere(() => chat.setDispatch(failed("run-1")));
  expect(lit("a")).toBe(true);
  for (const id of ["a", "b"]) seen.seen(id);
  await act(async () => views["a"]!.retryRun());
  await elsewhere(() => {});
  for (const id of ["a", "b"]) expect(lit(id)).toBe(false);
  await elsewhere(() => chat.setDispatch(failed("run-2")));
  expect(lit("a")).toBe(true);
  seen.seen("a");
  // A new message to the agent takes the failure away.
  await elsewhere(() => chat.setDispatch({ failedRun: undefined }));
  expect(lit("a")).toBe(false);
});
