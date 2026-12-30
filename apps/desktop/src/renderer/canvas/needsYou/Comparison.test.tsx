// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { stubDesktopBridge } from "../../desktopBridge.fixture";
import { WorkspaceSessionProvider } from "../../workspace/workspaceSession";
import { createTextDraft } from "../../workbench/textDraft";
import { NeedsYou, useNeedsYouStore, type NeedsYouStores } from "./NeedsYou";
import { DecisionWidget, RoomAnswer } from "./NeedsYouCards";
import { chatQuestionId } from "./needsYouStack";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function comparison(channel = "launch", answers = createTextDraft(), fromBadge = false) {
  vi.stubGlobal("crypto", webcrypto);
  const threadId = "studio";
  const messageId = "question";
  const channelId = "launch";
  const id = chatQuestionId(threadId, messageId);
  const question = {
    kind: "chat" as const,
    id,
    threadId,
    messageId,
    channelId,
    askedAtMs: 1,
    post: false,
  };
  const focus = fromBadge ? question : undefined;
  const images = [
    { option: "Daylight", attachmentId: "sun" },
    { option: "Night", attachmentId: "moon" },
  ];
  const poll = {
    threadId,
    messageId,
    options: images.map((image) => image.option),
    optionDetails: [null, "After sunset"],
  };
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
  let answered = false;
  type Activity = { workspaceId: string; paths?: string[] };
  const listeners = new Set<(event: Activity) => void>();
  const desktop = {
    onWorkspaceActivity: (listener: (event: Activity) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fileTokens: vi.fn(async (): Promise<{ tokens: (string | null)[] }> => ({
      tokens: ["a".repeat(32), "b".repeat(32)],
    })),
    listOpenQuestions: vi.fn(async () => ({
      truncated: false,
      questions: answered
        ? []
        : [{ workspaceId: "home", channelId, threadId, messageId, askedAtMs: 1, lane: "chat" }],
    })),
    listChannelThreads: vi.fn(async () => ({ threads: [{ id: threadId, channelId: channel }] })),
    describeWorkReferences: vi.fn(async () => ({ links: [] })),
    listChatMessages: vi.fn(async () => ({
      messages: [original, reply, { ...reply, id: "later", body: "Got it." }],
    })),
    listChatThreadDecisions: vi.fn(async () => ({
      decisions: [{ ...poll, state: "open" }],
    })),
    sendChatMessage: vi.fn(),
    resolveChatDecision: vi.fn(),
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
  const stores: NeedsYouStores = new Map();
  function Desk({ revision, inRoom }: { revision: number | null; inRoom: boolean }) {
    const store = useNeedsYouStore("home", home.report, stores);
    return (
      <>
        <NeedsYou home={home} store={store} behind={false} />
        {inRoom && (
          <RoomAnswer question={question} revision={0} home={home} store={store} close={vi.fn()} />
        )}
        {revision !== null && (
          <DecisionWidget
            answers={answers}
            home={home}
            store={store}
            decision={{ threadId, messageId, images }}
            channelId={channelId}
            revision={revision}
            focus={focus}
          />
        )}
      </>
    );
  }
  const widget = (revision: number | null, inRoom = false) => (
    <WorkspaceSessionProvider workspaceId="home">
      <Desk revision={revision} inRoom={inRoom} />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(widget(0));
  return {
    desktop,
    home,
    original,
    placement: {
      id: crypto.randomUUID(),
      reference: "decision",
      bounds: { x: 0, y: 0, width: 600, height: 480 },
      z: 1,
      decision: { threadId, messageId, images },
    },
    get drafts() {
      return stores.get("home")!.drafts;
    },
    get stack() {
      return stores.get("home")!.stack;
    },
    id,
    refresh: () => rerender(widget(1)),
    changed: (paths?: string[], workspaceId = "home") =>
      act(async () => {
        for (const listener of listeners) listener({ workspaceId, paths });
      }),
    switchAway: () => rerender(widget(null)),
    answerHere: () => rerender(widget(null, true)),
    returnToCanvas: () => rerender(widget(0)),
    closeDesktop() {
      rerender(<></>);
      stores.clear();
    },
    reopenWithUnmarkedReply(savedId: string) {
      reply.id = savedId;
      reply.body = "Night";
      rerender(widget(0));
    },
    answerFromPhone(savedId?: string) {
      if (savedId) reply.id = savedId;
      answered = true;
      desktop.listChatThreadDecisions.mockResolvedValue({
        decisions: [
          {
            ...poll,
            state: "resolved",
            ...{ chosenOption: "Night", resolvedByMessageId: reply.id },
          },
        ],
      });
      rerender(widget(1));
    },
  };
}

it.each([true, false])(
  "puts the custom editor away without losing its text when a canvas choice takes over (placed %s)",
  async (placed) => {
    const desk = comparison();
    if (placed)
      desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
    const widget = within(await screen.findByTestId("comparison"));
    for (const image of widget.getAllByRole("img")) fireEvent.load(image);
    fireEvent.click(await screen.findByTestId("needs-you-count"));
    const panel = within(await screen.findByTestId("needs-you"));
    const custom = await panel.findByRole("button", { name: "Your own answer" });
    fireEvent.click(custom);
    fireEvent.change(panel.getByRole("textbox"), { target: { value: "Use the wide crop" } });
    fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
    const cancel = panel.queryByRole("button", { name: "Cancel" });
    if (cancel) fireEvent.click(cancel);
    expect(desk.drafts.chat(desk.id).text).toBe("Use the wide crop");
    expect(panel.queryByRole("textbox", { name: "Your own answer" })).toBeNull();
    expect(!!cancel).toBe(placed);
    fireEvent.click(custom);
    expect(panel.getByDisplayValue("Use the wide crop")).toBeTruthy();
    expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  "restores an older pick only for an ordinary poll (placed comparison %s)",
  async (placed) => {
    const desk = comparison();
    desk.home.canvasOf.mockReturnValue({
      id: "page",
      title: "Studio",
      cards: placed ? [desk.placement] : [],
    });
    await screen.findByTestId("comparison");
    act(() =>
      desk.drafts.setChat(desk.id, {
        option: "Night",
        text: "",
        notes: [["Night", "Keep the moon"]],
      }),
    );
    desk.closeDesktop();
    desk.desktop.fileTokens.mockResolvedValue({ tokens: ["a".repeat(32), "c".repeat(32)] });
    desk.switchAway();
    fireEvent.click(await screen.findByTestId("needs-you-count"));
    const panel = within(await screen.findByTestId("needs-you"));
    const button = await panel.findByRole("button", { name: placed ? "Choose Night" : "Night" });
    const send = panel.getByRole("button", { name: "Send answer" });
    if (placed) {
      await panel.findByAltText("moon.png");
      for (const image of panel.getAllByRole("img")) fireEvent.load(image);
      fireEvent.click(send);
      expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
      expect(button.getAttribute("aria-pressed")).toBe("false");
      expect(panel.getByText(/choose again/i)).toBeTruthy();
      fireEvent.click(button);
    }
    expect(panel.getByDisplayValue("Keep the moon")).toBeTruthy();
    desk.desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "answer" } });
    fireEvent.click(send);
    await waitFor(() =>
      expect(desk.desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: "Night\n\nKeep the moon" }),
      ),
    );
  },
);

it.each(["error before", "error after", "load before", "load after"])(
  "ignores a detached preview's %s the new preview loads",
  async (order) => {
    const desk = comparison();
    const widget = within(await screen.findByTestId("comparison"));
    const day = widget.getByAltText("sun.png");
    const pending = widget.getByAltText("moon.png");
    fireEvent.load(day);
    await desk.changed(["moon.png"]);
    await waitFor(() => expect(widget.getByAltText("moon.png")).not.toBe(pending));
    expect(widget.getByAltText("moon.png").getAttribute("src")).not.toBe(
      pending.getAttribute("src"),
    );
    const late = () =>
      order.startsWith("error") ? fireEvent.error(pending) : fireEvent.load(pending);
    if (order.endsWith("before")) late();
    expect(widget.getByRole("button", { name: "Choose Night" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(widget.getByAltText("sun.png")).toBe(day);
    fireEvent.load(widget.getByAltText("moon.png"));
    if (order.endsWith("after")) late();
    fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
    expect(widget.getByRole("textbox")).toBeTruthy();
  },
);

async function review(inRoom = false) {
  const desk = comparison();
  desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
  await screen.findByTestId("comparison");
  if (inRoom) desk.answerHere();
  else {
    desk.switchAway();
    fireEvent.click(await screen.findByTestId("needs-you-count"));
  }
  const panel = within(await screen.findByTestId("needs-you-card"));
  await panel.findByAltText("moon.png");
  for (const image of panel.getAllByRole("img")) fireEvent.load(image);
  return { desk, panel, user: userEvent.setup() };
}

it.each([false, true])("switches from image 2 to 3 before Enter (in Room %s)", async (inRoom) => {
  const { desk, panel, user } = await review(inRoom);
  await user.keyboard("23{Enter}");
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
  const custom = panel.getByRole("button", { name: "Your own answer" });
  expect(custom.getAttribute("aria-keyshortcuts")).toBe("3");
  expect(custom.querySelector('kbd[data-key="3"]')).toBeTruthy();
  const text = panel.getByRole("textbox", { name: "Your own answer" });
  expect(document.activeElement).toBe(text);
  await user.keyboard("Use 123");
  custom.focus();
  await user.keyboard("1");
  expect(panel.getByRole("button", { name: "Choose Daylight" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  await user.keyboard("3");
  expect(panel.getByDisplayValue("Use 123")).toBe(document.activeElement);
  panel.getByRole("button", { name: "Decline" }).focus();
  await user.keyboard("2");
  expect(document.activeElement).toBe(panel.getByRole("button", { name: "Send answer" }));
  expect(panel.queryByRole("textbox", { name: "Your own answer" })).toBeNull();
  expect(desk.drafts.chat(desk.id).text).toBe("Use 123");
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
});

it.each([false, true])(
  "leaves a note, cancels and resumes the checked choice (in Room %s)",
  async (inRoom) => {
    const { desk, panel, user } = await review(inRoom);
    await user.keyboard("2");
    await user.click(panel.getByRole("textbox"));
    await user.keyboard("123{Shift>}{Enter}{/Shift}Keep{Escape}");
    expect(document.activeElement).toBe(panel.getByRole("button", { name: "Send answer" }));
    await user.keyboard("{Escape}");
    expect(panel.queryByRole("textbox")).toBeNull();
    const night = panel.getByRole("button", { name: "Choose Night" });
    expect(document.activeElement).toBe(night);
    await user.keyboard("2");
    expect(panel.getByDisplayValue("123 Keep")).toBeTruthy();
    await user.click(panel.getByRole("button", { name: "Cancel" }));
    expect(panel.queryByRole("textbox")).toBeNull();
    await user.click(night);
    expect(panel.getByDisplayValue("123 Keep")).toBeTruthy();
    await user.click(night);
    expect(panel.queryByRole("textbox")).toBeNull();
    expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
    await user.click(night);
    desk.desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "answer" } });
    panel.getByRole("button", { name: "Your own answer" }).focus();
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() =>
      expect(desk.desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: "Night\n\n123\nKeep" }),
      ),
    );
    expect(desk.desktop.fileTokens).toHaveBeenCalledWith({
      workspaceId: "home",
      paths: ["sun.png", "moon.png"],
      imageObjectIds: ["sun", "moon"],
    });
  },
);

it("keeps Details and an extra preview through a refresh until access is lost", async () => {
  const desk = comparison();
  desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
  await screen.findByTestId("comparison");
  desk.switchAway();
  desk.original.body += " @[work:" + "A".repeat(43) + "]";
  desk.original.attachments.push({
    ...desk.original.attachments[0]!,
    attachmentId: "extra",
    objectId: "extra",
    pathHint: "extra.png",
  });
  fireEvent.click(await screen.findByTestId("needs-you-count"));
  const details = await screen.findByRole("button", { name: "Details" });
  fireEvent.click(details);
  fireEvent.click(screen.getByRole("button", { name: "Preview extra.png" }));
  const preview = await screen.findByRole("dialog", { name: "extra.png" });
  const listing = desk.desktop.listChannelThreads;
  const refresh = Promise.withResolvers<Awaited<ReturnType<typeof listing>>>();
  listing.mockClear().mockReturnValueOnce(refresh.promise);
  await desk.changed(["unrelated.md"]);
  await waitFor(() => expect(listing).toHaveBeenCalledOnce());
  expect(preview.isConnected).toBe(true);
  await act(async () => refresh.resolve({ threads: [{ id: "studio", channelId: "launch" }] }));
  expect(screen.getByRole("dialog", { name: "extra.png" })).toBe(preview);
  expect(details.isConnected).toBe(true);
  expect(details.getAttribute("aria-expanded")).toBe("true");
  listing.mockResolvedValue({ threads: [] });
  await desk.changed(["unrelated.md"]);
  await screen.findByTestId("needs-you-unread");
  expect(preview.isConnected).toBe(false);
  expect(details.isConnected).toBe(false);
});

it.each(["same canvas", "another canvas", "Answer here"])(
  "checks an image choice made in an open review (%s)",
  async (place) => {
    const desk = comparison();
    desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
    await screen.findByTestId("comparison");
    if (place === "Answer here") desk.answerHere();
    else {
      if (place === "another canvas") desk.switchAway();
      fireEvent.click(await screen.findByTestId("needs-you-count"));
    }
    const panel = within(await screen.findByTestId("needs-you-card"));
    const night = await panel.findByRole("button", { name: "Choose Night" });
    await panel.findByAltText("moon.png");
    expect(panel.queryByTestId("needs-you-poll-options")).toBeNull();
    expect(document.activeElement).toBe(panel.getByRole("button", { name: "Choose Daylight" }));
    for (const image of panel.getAllByRole("img")) fireEvent.load(image);
    fireEvent.click(night);
    const note = panel.getByRole("textbox");
    fireEvent.change(note, { target: { value: "Keep the shadows." } });
    desk.desktop.fileTokens.mockResolvedValue({ tokens: ["a".repeat(32), "d".repeat(32)] });
    if (place !== "another canvas") await desk.changed(["moon.png"]);
    fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
    expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
    await panel.findByText(/choose again/i);
    expect(night.getAttribute("aria-pressed")).toBe("false");
    expect(panel.getByDisplayValue("Keep the shadows.")).toBe(note);
    expect(panel.getAllByRole("img")).toHaveLength(2);
    expect(panel.getByAltText("moon.png").getAttribute("src")).toContain("d".repeat(32));
    for (const image of panel.getAllByRole("img")) fireEvent.load(image);
    expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
    const user = userEvent.setup();
    night.focus();
    await user.keyboard("2");
    expect(document.activeElement).toBe(panel.getByRole("button", { name: "Send answer" }));
    desk.desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "answer" } });
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(desk.desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: "Night\n\nKeep the shadows." }),
      ),
    );
    expect(desk.desktop.fileTokens).toHaveBeenCalledWith({
      workspaceId: "home",
      paths: ["sun.png", "moon.png"],
      imageObjectIds: ["sun", "moon"],
    });
  },
);

it.each([
  { inRoom: false, missing: 1, unavailable: "gone" },
  { inRoom: true, missing: 0, unavailable: null },
])(
  "keeps the surviving picture when one file is unavailable on disk (in Room $inRoom)",
  async ({ inRoom, missing, unavailable }) => {
    const { desk, panel, user } = await review(inRoom);
    const paths = ["sun.png", "moon.png"];
    const names = ["Daylight", "Night"];
    const remaining = 1 - missing;
    const tokens: (string | null)[] = ["a".repeat(32), "b".repeat(32)];
    async function replace(side: number, token: string | null) {
      tokens[side] = token;
      desk.desktop.fileTokens.mockResolvedValue({ tokens: [...tokens] });
      await desk.changed([paths[side]!]);
    }
    await user.keyboard("2");
    const note = panel.getByRole("textbox");
    fireEvent.change(note, { target: { value: "Keep the skyline" } });
    const reviewed = desk.drafts.chat(desk.id).comparison;
    await replace(missing, unavailable);
    await panel.findByText(/verify both images/i);
    expect(panel.queryAllByRole("img").map((image) => image.getAttribute("alt"))).toEqual([
      paths[remaining],
    ]);
    const survivor = panel.getByAltText(paths[remaining]!);
    expect(survivor.getAttribute("src")).toContain("contentToken=" + tokens[remaining]);
    fireEvent.load(survivor);
    expect(panel.queryByRole("button", { name: "Inspect " + names[missing] })).toBeNull();
    await user.click(panel.getByRole("button", { name: "Inspect " + names[remaining] }));
    const preview = await screen.findByRole("dialog", { name: paths[remaining] });
    expect(within(preview).queryByRole("button", { name: "Next image" })).toBeNull();
    await user.keyboard("{Escape}");
    for (const name of names) {
      const button = panel.getByRole("button", { name: "Choose " + name });
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(button);
    }
    const send = panel.getByRole("button", { name: "Send answer" });
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.click(send);
    fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
    expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
    expect(desk.drafts.chat(desk.id).comparison).toBe(reviewed);
    expect(localStorage.getItem("dohc:comparison:home")).toBeNull();
    await replace(remaining, "d".repeat(32));
    await waitFor(() =>
      expect(panel.getByAltText(paths[remaining]!).getAttribute("src")).toContain(
        tokens[remaining],
      ),
    );
    await replace(missing, "e".repeat(32));
    await panel.findByText(/choose again/i);
    for (const image of panel.getAllByRole("img")) fireEvent.load(image);
    expect(panel.getAllByRole("img")).toHaveLength(2);
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.click(panel.getByRole("button", { name: "Choose Night" }));
    expect(panel.getByDisplayValue("Keep the skyline")).toBe(note);
    desk.desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "answer" } });
    fireEvent.click(send);
    await waitFor(() =>
      expect(desk.desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: "Night\n\nKeep the skyline" }),
      ),
    );
  },
);

it.each(["custom", "decline"])(
  "keeps the %s action when an attached image is unavailable",
  async (action) => {
    const desk = comparison();
    desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
    await screen.findByTestId("comparison");
    desk.switchAway();
    desk.original.attachments.pop();
    fireEvent.click(await screen.findByTestId("needs-you-count"));
    const panel = within(await screen.findByTestId("needs-you"));
    await panel.findByText(/no longer available together/i);
    expect(panel.getByRole("button", { name: "Preview sun.png" })).toBeTruthy();
    expect(panel.queryByTestId("needs-you-poll-options")).toBeNull();
    expect(panel.queryByTestId("needs-you-comparison")).toBeNull();
    desk.desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "answer" } });
    if (action === "custom") {
      fireEvent.click(panel.getByRole("button", { name: "Your own answer" }));
      const note = panel.getByRole("textbox");
      fireEvent.change(note, { target: { value: "Please send both files." } });
      fireEvent.keyDown(note, { key: "Enter", ctrlKey: true });
    } else fireEvent.click(panel.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(desk.desktop.sendChatMessage).toHaveBeenCalledOnce());
    expect(desk.desktop.sendChatMessage.mock.calls[0]![0].resolves).toEqual([
      { messageId: "question" },
    ]);
  },
);

it.each(["Room", "question"])(
  "retires the old review through a failed %s read and retry",
  async (read) => {
    const desk = comparison();
    desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
    await screen.findByTestId("comparison");
    desk.switchAway();
    fireEvent.click(await screen.findByTestId("needs-you-count"));
    await screen.findByTestId("needs-you-comparison");
    if (read === "Room")
      desk.desktop.listChannelThreads.mockRejectedValueOnce(new Error("Room unavailable"));
    else desk.desktop.listChatMessages.mockRejectedValueOnce(new Error("Question unavailable"));
    await desk.changed(["unrelated.md"]);
    await waitFor(() => expect(screen.queryByTestId("needs-you-comparison")).toBeNull());
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    expect(screen.queryByText("Which frame?")).toBeNull();
    const refresh =
      Promise.withResolvers<Awaited<ReturnType<typeof desk.desktop.listChannelThreads>>>();
    desk.desktop.listChannelThreads.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByTestId("needs-you-comparison")).toBeNull();
    expect(screen.queryByText("Which frame?")).toBeNull();
    await act(async () => refresh.resolve({ threads: [{ id: "studio", channelId: "launch" }] }));
    await screen.findByTestId("needs-you-comparison");
  },
);

it("does not display a comparison or read its files after another Room takes over", async () => {
  const desk = comparison("another");
  desk.home.canvasOf.mockReturnValue({ id: "page", title: "Studio", cards: [desk.placement] });
  await screen.findByTestId("comparison-unread");
  desk.switchAway();
  fireEvent.click(await screen.findByTestId("needs-you-count"));
  await screen.findByTestId("needs-you-unread");
  expect(desk.desktop.listChatMessages).not.toHaveBeenCalled();
  expect(desk.desktop.fileTokens).not.toHaveBeenCalled();
});

it("clears a verification warning after a replacement and a restore", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  desk.desktop.fileTokens.mockRejectedValueOnce(new Error("stale"));
  fireEvent.click(widget.getByRole("button", { name: "Send answer" }));
  await widget.findByText(/verify both images/i);
  desk.desktop.fileTokens.mockResolvedValueOnce({ tokens: ["a".repeat(32), "c".repeat(32)] });
  await desk.changed(["moon.png"]);
  await widget.findByText(/choose again/i);
  await desk.changed(["moon.png"]);
  await waitFor(() => expect(widget.queryByText(/choose again/i)).toBeNull());
  expect(widget.queryByRole("alert")).toBeNull();
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
});

it("checks the new path after a rename and refuses a different object there", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  fireEvent.change(widget.getByRole("textbox"), { target: { value: "Keep the moon" } });
  desk.original.attachments[1]!.pathHint = "renamed.png";
  desk.refresh();
  await screen.findByAltText("renamed.png");
  for (const image of screen.getAllByRole("img")) fireEvent.load(image);
  desk.desktop.fileTokens.mockRejectedValueOnce(new Error("object changed"));
  fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
  await screen.findByText(/verify both images/i);
  expect(desk.desktop.fileTokens).toHaveBeenCalledWith({
    workspaceId: "home",
    paths: ["sun.png", "renamed.png"],
    imageObjectIds: ["sun", "moon"],
  });
  expect(screen.getByDisplayValue("Keep the moon")).toBeTruthy();
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
});

it("refreshes both sides of a saved decision without a chat event", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  desk.desktop.sendChatMessage.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(widget.getByRole("button", { name: "Send answer" }));
  await waitFor(() => expect(desk.desktop.sendChatMessage).toHaveBeenCalledOnce());
  const { messageId } = desk.desktop.sendChatMessage.mock.calls[0]![0];
  desk.closeDesktop();
  desk.answerFromPhone(messageId);
  const read = within(await screen.findByTestId("comparison"));
  const button = read.getByRole("button", { name: "Choose Night" });
  expect(button.getAttribute("aria-pressed")).toBe("true");
  desk.desktop.fileTokens.mockClear();
  await desk.changed(["elsewhere.png"]);
  await desk.changed(["moon.png"], "another");
  expect(desk.desktop.fileTokens).not.toHaveBeenCalled();
  for (const side of [0, 1]) {
    const path = side === 0 ? "sun.png" : "moon.png";
    const tokens = ["c".repeat(32), (side === 0 ? "b" : "d").repeat(32)];
    desk.desktop.fileTokens.mockResolvedValue({ tokens });
    await desk.changed([path]);
    await waitFor(() =>
      expect(read.getByAltText(path).getAttribute("src")).toContain(tokens[side]),
    );
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(read.getByText(/changed since/i)).toBeTruthy();
  }
  expect(read.getByTestId("comparison-reply").textContent).toContain("Night");
});

it("does not move focus out of a note or replay a badge jump on image refresh", async () => {
  const user = userEvent.setup();
  const desk = comparison("launch", createTextDraft(), true);
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  expect(document.activeElement).toBe(widget.getByRole("button", { name: "Choose Daylight" }));
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  const note = widget.getByRole("textbox");
  await user.type(note, "Take ");
  desk.desktop.fileTokens.mockResolvedValue({ tokens: ["a".repeat(32), "c".repeat(32)] });
  desk.refresh();
  await screen.findByText(/choose again/i);
  for (const image of screen.getAllByRole("img")) fireEvent.load(image);
  await user.keyboard("2 ");
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(note);
  expect((note as HTMLTextAreaElement).value).toBe("Take 2 ");
});

it("retries an unavailable replacement on capture and shows only one warning after Enter", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  const note = widget.getByRole("textbox");
  fireEvent.change(note, { target: { value: "Use this crop." } });
  const tokens = ["a".repeat(32), "c".repeat(32)];
  desk.desktop.fileTokens
    .mockRejectedValueOnce(new Error("Capture pending"))
    .mockResolvedValue({ tokens });
  fireEvent.keyDown(note, { key: "Enter" });
  await screen.findByText(/choose again/i);
  fireEvent.error(screen.getByAltText("moon.png"));
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  await desk.changed(["moon.png"]);
  expect((await screen.findByAltText("moon.png")).getAttribute("src")).toContain(tokens[1]);
  for (const image of screen.getAllByRole("img")) fireEvent.load(image);
  expect(screen.getByRole("button", { name: "Choose Night" }).getAttribute("aria-disabled")).toBe(
    "false",
  );
  expect(screen.getByDisplayValue("Use this crop.")).toBeTruthy();
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
});

it.each(["Send", "Enter"])(
  "requires a new choice before using a canvas note in Needs You with %s",
  async (action) => {
    const desk = comparison();
    const widget = within(await screen.findByTestId("comparison"));
    for (const image of widget.getAllByRole("img")) fireEvent.load(image);
    fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
    fireEvent.change(widget.getByRole("textbox"), { target: { value: "Use this crop." } });
    if (action === "Enter")
      act(() =>
        desk.drafts.setChat(desk.id, (current) => ({ ...current, text: "An older alternative" })),
      );
    desk.switchAway();
    desk.desktop.fileTokens.mockResolvedValue({ tokens: ["a".repeat(32), "c".repeat(32)] });
    fireEvent.click(await screen.findByTestId("needs-you-count"));
    const panel = within(await screen.findByTestId("needs-you"));
    const button = await panel.findByRole("button", { name: "Night" });
    const send = panel.getByRole("button", { name: "Send answer" });
    const submit = () =>
      action === "Send"
        ? fireEvent.click(send)
        : fireEvent.keyDown(panel.queryByRole("textbox") ?? button, {
            key: "Enter",
            ctrlKey: true,
          });
    submit();
    expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(panel.queryByRole("textbox")).toBeNull();
    if (action === "Enter") {
      fireEvent.click(panel.getByRole("button", { name: "Your own answer" }));
      expect(panel.getByDisplayValue("An older alternative")).toBeTruthy();
    }
    fireEvent.click(button);
    expect(panel.getByDisplayValue("Use this crop.")).toBeTruthy();
    desk.desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "answer" } });
    submit();
    await waitFor(() =>
      expect(desk.desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ body: "Night\n\nUse this crop." }),
      ),
    );
  },
);

it.each([0, 1])(
  "rechecks frame %i on Send and keeps the note for a fresh choice",
  async (changed) => {
    const { desktop } = comparison();
    const widget = within(await screen.findByTestId("comparison"));
    for (const image of widget.getAllByRole("img")) fireEvent.load(image);
    fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
    fireEvent.change(widget.getByRole("textbox"), { target: { value: "Hold the crop." } });
    const tokens = ["a".repeat(32), "b".repeat(32)];
    tokens[changed] = "c".repeat(32);
    desktop.fileTokens.mockResolvedValue({ tokens });
    fireEvent.click(widget.getByRole("button", { name: "Send answer" }));
    await screen.findByText(/choose again/i);
    expect(desktop.sendChatMessage).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("Hold the crop.")).toBeTruthy();
    expect(screen.getAllByRole("img")[changed]!.getAttribute("src")).toContain(tokens[changed]);
    for (const image of screen.getAllByRole("img")) fireEvent.load(image);
    expect(
      (screen.getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Choose Night" }));
    desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    await waitFor(() =>
      expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          body: "Night\n\nHold the crop.",
          resolves: [{ messageId: "question", chosenOption: "Night" }],
        }),
      ),
    );
  },
);

it("rechecks a restored draft and never sends it if the canvas closes during verification", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  fireEvent.change(widget.getByRole("textbox"), { target: { value: "Hold the crop." } });
  desk.closeDesktop();
  const pair = { tokens: ["c".repeat(32), "b".repeat(32)] };
  desk.desktop.fileTokens.mockResolvedValue(pair);
  desk.returnToCanvas();
  expect(await screen.findByText(/choose again/i)).toBeTruthy();
  for (const image of screen.getAllByRole("img")) fireEvent.load(image);
  fireEvent.keyDown(screen.getByDisplayValue("Hold the crop."), { key: "Enter" });
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Choose Night" }));
  const pending = Promise.withResolvers<typeof pair>();
  desk.desktop.fileTokens.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
  expect(desk.desktop.fileTokens).toHaveBeenLastCalledWith({
    workspaceId: "home",
    paths: ["sun.png", "moon.png"],
    imageObjectIds: ["sun", "moon"],
  });
  desk.switchAway();
  await act(async () => pending.resolve(pair));
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
  desk.returnToCanvas();
  expect(await screen.findByDisplayValue("Hold the crop.")).toBeTruthy();
  expect(screen.queryByText(/choose again/i)).toBeNull();
});

it("keeps a replaced image separate from the recorded choice after restart", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
  desk.desktop.sendChatMessage.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(widget.getByRole("button", { name: "Send answer" }));
  await waitFor(() => expect(desk.desktop.sendChatMessage).toHaveBeenCalledOnce());
  const { messageId } = desk.desktop.sendChatMessage.mock.calls[0]![0];
  desk.closeDesktop();
  desk.desktop.fileTokens.mockResolvedValue({ tokens: ["a".repeat(32), "d".repeat(32)] });
  desk.answerFromPhone(messageId);
  expect((await screen.findByTestId("comparison-reply")).textContent).toContain("Night");
  expect(screen.getByText(/changed since/i)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Choose Night" }).getAttribute("aria-pressed")).toBe(
    "false",
  );
});

it("sends the numbered image and its own note on Enter", async () => {
  const user = userEvent.setup();
  const { desktop } = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  const day = widget.getByRole("button", { name: "Choose Daylight" });
  const send = widget.getByRole("button", { name: "Send answer" });
  day.focus();
  await user.keyboard("2");
  expect(document.activeElement).toBe(send);
  const night = widget.getByRole("button", {
    name: "Choose Night",
    description: "After sunset moon.png",
  });
  const note = widget.getByRole("textbox", { name: "Note for this choice", description: "Night" });
  await user.type(note, "Hold for 1 second.");
  await user.click(day);
  expect(document.activeElement).toBe(day);
  expect(widget.getByRole("button", { name: "Send answer", description: "Daylight" })).toBe(send);
  await user.keyboard("2");
  expect(night.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(send);
  expect(desktop.sendChatMessage).not.toHaveBeenCalled();
  desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "reply" } });
  await user.keyboard("{Enter}");
  expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      body: "Night\n\nHold for 1 second.",
      resolves: [{ messageId: "question", chosenOption: "Night" }],
    }),
  );
});

it("carries a Room choice and every note into a newly paired comparison", async () => {
  const user = userEvent.setup();
  const answers = createTextDraft();
  answers.set(
    JSON.stringify({
      question: { choice: 1, notes: { 0: "Crop", 1: "Keep" }, other: "Alternative" },
      another: { choice: 0, notes: {}, other: "" },
    }),
  );
  const { drafts, id, desktop } = comparison("launch", answers);
  const widget = within(await screen.findByTestId("comparison"));
  expect((widget.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep");
  expect(drafts.chat(id)).toEqual({
    room: { channelId: "launch", threadId: "studio", messageId: "question", askedAtMs: 1 },
    option: "Night",
    notes: [
      ["Daylight", "Crop"],
      ["Night", "Keep"],
    ],
    text: "Alternative",
  });
  expect(Object.keys(JSON.parse(answers.get()))).toEqual(["another"]);
  const send = widget.getByRole("button", { name: "Send answer" });
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  expect(document.activeElement).not.toBe(send);
  const day = widget.getByRole("button", { name: "Choose Daylight", description: "sun.png" });
  day.focus();
  fireEvent.keyDown(day, { key: "2", repeat: true });
  fireEvent.keyDown(day, { key: "@", code: "Digit2", shiftKey: true });
  expect(document.activeElement).toBe(day);
  // On AZERTY the same physical key produces a digit with Shift.
  fireEvent.keyDown(day, { key: "2", code: "Digit2", shiftKey: true });
  expect(document.activeElement).toBe(send);
  expect(desktop.sendChatMessage).not.toHaveBeenCalled();
  desktop.sendChatMessage.mockResolvedValueOnce({ message: { id: "reply" } });
  await user.keyboard("{Enter}");
  expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      body: "Night\n\nKeep",
      resolves: [{ messageId: "question", chosenOption: "Night" }],
    }),
  );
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
  expect(night.getAttribute("aria-pressed")).toBe("false");
  expect(widget.getByText(/versions reviewed.*unknown/i)).toBeTruthy();
  expect(stack.view().waiting).toBe(0);
  expect(desktop.sendChatMessage).not.toHaveBeenCalled();
  fireEvent.click(widget.getByRole("button", { name: "Close" }));
  expect(widget.queryByText(/Cut to wide/u)).toBeNull();
});

it.each(["this computer", "phone", "still open"])(
  "reconciles an interrupted send by message ID (%s)",
  async (outcome) => {
    const desk = comparison();
    const widget = within(await screen.findByTestId("comparison"));
    for (const image of widget.getAllByRole("img")) fireEvent.load(image);
    fireEvent.click(widget.getByRole("button", { name: "Choose Night" }));
    if (outcome !== "still open")
      fireEvent.change(widget.getByRole("textbox"), { target: { value: "Hold for 3 seconds." } });
    desk.desktop.sendChatMessage.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(widget.getByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(desk.desktop.sendChatMessage).toHaveBeenCalledOnce());
    const { messageId } = desk.desktop.sendChatMessage.mock.calls[0]![0];
    expect(messageId).toMatch(/^message-/);
    desk.closeDesktop();
    if (outcome === "still open") {
      desk.reopenWithUnmarkedReply(messageId);
      await screen.findByText("Sent your answer. dohc could not mark the question answered.");
      expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(desk.desktop.resolveChatDecision).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "home",
        threadId: "studio",
        messageId: "question",
        chosenOption: "Night",
        resolvedByMessageId: messageId,
      });
      expect(desk.desktop.sendChatMessage).toHaveBeenCalledOnce();
      return;
    }
    desk.answerFromPhone(outcome === "this computer" ? messageId : undefined);
    expect((await screen.findByTestId("comparison-reply")).textContent).toBe(
      "Night\n\nHold for 3 seconds.",
    );
    if (outcome === "phone") expect(screen.getByText(/may not have been sent/u)).toBeTruthy();
    else {
      expect(screen.queryByTestId("needs-you-ended")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Choose Night" }).getAttribute("aria-pressed"),
      ).toBe("true");
      expect(screen.queryByText(/versions reviewed.*unknown/i)).toBeNull();
    }
    expect(desk.desktop.sendChatMessage).toHaveBeenCalledOnce();
  },
);

it("keeps a choice's exception when a phone answers while desktop is closed", async () => {
  const desk = comparison();
  const widget = within(await screen.findByTestId("comparison"));
  for (const image of widget.getAllByRole("img")) fireEvent.load(image);
  fireEvent.click(widget.getByRole("button", { name: "Choose Daylight" }));
  const exception = "Keep the shadows from Night";
  fireEvent.change(widget.getByRole("textbox"), { target: { value: exception } });
  desk.switchAway();
  desk.returnToCanvas();
  expect(await screen.findByDisplayValue(exception)).toBeTruthy();
  desk.closeDesktop();
  desk.answerFromPhone();
  expect((await screen.findByTestId("comparison-reply")).textContent).toBe(
    "Night\n\nHold for 3 seconds.",
  );
  expect(screen.getByRole("button", { name: "Choose Night" }).getAttribute("aria-pressed")).toBe(
    "false",
  );
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByTestId("needs-you-ended")?.querySelector("blockquote")?.textContent).toBe(
    "Daylight\n\n" + exception,
  );
  expect(desk.stack.view()).toMatchObject({ waiting: 0, unsent: 1 });
  expect(desk.desktop.sendChatMessage).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("needs-you-count")).toBeNull();
  expect(localStorage.getItem("dohc:needs-you:home")).toBeNull();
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
