// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { stubDesktopBridge } from "../../desktopBridge.fixture";
import { WorkspaceSessionProvider } from "../../workspace/workspaceSession";
import { createTextDraft } from "../../workbench/textDraft";
import { DecisionWidget } from "./NeedsYouCards";
import { createNeedsYouDrafts } from "./needsYouDrafts";
import { createNeedsYouSends } from "./needsYouSends";
import { createNeedsYouStack, chatQuestionId } from "./needsYouStack";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function comparison(channel = "launch", answers = createTextDraft()) {
  const threadId = "studio";
  const messageId = "question";
  const channelId = "launch";
  const id = chatQuestionId(threadId, messageId);
  const images = [
    { option: "Daylight", attachmentId: "sun" },
    { option: "Night", attachmentId: "moon" },
  ];
  const original = {
    id: messageId,
    threadId,
    body: "Which frame?",
    attachments: images.map(({ attachmentId }) => ({
      threadId,
      messageId,
      attachmentId,
      objectId: attachmentId,
      pathHint: attachmentId + ".png",
      targetKind: "file",
    })),
  };
  const reply = { id: "phone", threadId, body: "Night\n\nHold for 3 seconds." };
  const desktop = {
    listChannelThreads: vi.fn(async () => ({ threads: [{ id: threadId, channelId: channel }] })),
    listChatMessages: vi.fn(async () => ({
      messages: [original, reply, { ...reply, id: "later", body: "Got it." }],
    })),
    listChatThreadDecisions: vi.fn(async () => ({
      decisions: [{ threadId, messageId, state: "open", options: images.map((i) => i.option) }],
    })),
    sendChatMessage: vi.fn(),
  };
  stubDesktopBridge(desktop);
  const home = {
    workspaceId: "home",
    report: vi.fn(),
    notice: vi.fn(),
    canvasOf: vi.fn(),
    openChat: vi.fn(),
    openWidget: vi.fn(),
    openPath: vi.fn(),
  };
  const drafts = createNeedsYouDrafts({
    storageKey: "comparison",
    storage: () => localStorage,
    onUnsaved: vi.fn(),
  });
  const stack = createNeedsYouStack({ begun: drafts.written, dropped: drafts.clear });
  const store = { drafts, stack, sends: createNeedsYouSends() };
  stack.readChats({
    questions: [{ kind: "chat", channelId, id, threadId, messageId, askedAtMs: 1, post: false }],
    whole: true,
  });
  const widget = (revision: number) => (
    <WorkspaceSessionProvider workspaceId="home">
      <DecisionWidget
        answers={answers}
        home={home}
        store={store}
        decision={{ threadId, messageId, images }}
        channelId={channelId}
        revision={revision}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(widget(0));
  return {
    desktop,
    drafts,
    id,
    stack,
    answerFromPhone() {
      desktop.listChatThreadDecisions.mockResolvedValue({
        decisions: [
          {
            threadId,
            messageId,
            state: "resolved",
            options: ["Daylight", "Night"],
            ...{ chosenOption: "Night", resolvedByMessageId: reply.id },
          },
        ],
      });
      rerender(widget(1));
    },
  };
}

it("carries a Room choice and every note into a newly paired comparison", async () => {
  const answers = createTextDraft();
  answers.set(
    JSON.stringify({
      question: { choice: 1, notes: { 0: "Crop", 1: "Keep" }, other: "Alternative" },
      another: { choice: 0, notes: {}, other: "" },
    }),
  );
  const { drafts, id } = comparison("launch", answers);
  const widget = within(await screen.findByTestId("comparison"));
  expect((widget.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep");
  expect(drafts.chat(id)).toEqual({
    option: "Night",
    notes: [
      ["Daylight", "Crop"],
      ["Night", "Keep"],
    ],
    text: "Alternative",
  });
  expect(Object.keys(JSON.parse(answers.get()))).toEqual(["another"]);
});

it("never reads the contents of a comparison from another Room", async () => {
  const { desktop } = comparison("another");
  await screen.findByTestId("comparison-unread");
  expect(desktop.listChatMessages).not.toHaveBeenCalled();
  expect(desktop.listChatThreadDecisions).not.toHaveBeenCalled();
});

it("keeps the unsent words when a phone answers and shows the actual winning reply", async () => {
  const { desktop, stack, answerFromPhone } = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  const day = widget.getByRole("button", { name: "Choose Daylight" });
  const night = widget.getByRole("button", { name: "Choose Night" });
  fireEvent.click(day);
  fireEvent.change(widget.getByRole("textbox"), { target: { value: "Cut to wide." } });
  fireEvent.click(night);
  expect((widget.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  fireEvent.click(day);
  expect((widget.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Cut to wide.");
  answerFromPhone();
  expect((await widget.findByTestId("comparison-reply")).textContent).toBe(
    "Night\n\nHold for 3 seconds.",
  );
  expect(widget.getByText(/Cut to wide/u)).toBeTruthy();
  expect(night.getAttribute("aria-pressed")).toBe("true");
  expect(stack.view().waiting).toBe(0);
  expect(desktop.sendChatMessage).not.toHaveBeenCalled();
  fireEvent.click(widget.getByRole("button", { name: "Close" }));
  expect(widget.queryByText(/Cut to wide/u)).toBeNull();
});

it("keeps a failed image from being chosen and lets it load again", async () => {
  comparison();
  const widget = within(await screen.findByTestId("comparison"));
  const [day, night] = widget.getAllByRole("img");
  fireEvent.load(day!);
  fireEvent.error(night!);
  fireEvent.click(widget.getByRole("button", { name: "Choose Daylight" }));
  expect(widget.queryByRole("textbox")).toBeNull();
  fireEvent.click(widget.getByRole("button", { name: "Try again" }));
  fireEvent.load(widget.getByAltText("moon.png"));
  fireEvent.click(widget.getByRole("button", { name: "Choose Daylight" }));
  expect(widget.getByRole("textbox")).toBeTruthy();
});
