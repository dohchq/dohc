// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CanvasThreadView } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasThread, CanvasThreadPicker } from "./CanvasThreads";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import { WidgetFrame } from "./WidgetSettings";
import { playSound } from "../sound";
import { initWindowFocus } from "../windowFocus";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

vi.mock("../sound", () => ({ playSound: vi.fn() }));
let tellFocus = (_event: { focused: boolean }) => {};
vi.stubGlobal("dohcDesktop", {
  onWindowFocused: (listener: typeof tellFocus) => void (tellFocus = listener),
});
initWindowFocus();
tellFocus({ focused: true });

const canvasId = "22222222-2222-4222-8222-222222222222";
const link = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Review the launch",
  bounds: { x: 0, y: 0, width: 430, height: 400 },
};
const main: CanvasThreadView = {
  title: "Review the launch",
  model: "Codex",
  status: "idle",
  readOnly: false,
  questionId: null,
  waiting: false,
  messages: [
    { id: "1", author: "user", text: "Review the shop", truncated: false },
    { id: "2", author: "agent", text: "The shop is ready.", truncated: false },
  ],
  children: [],
  more: false,
  finishedAtMs: { main: [], child: [] },
};
const views: { main: CanvasThreadView; child: CanvasThreadView } = { main, child: main };
let tellWaits = (_event: { workspaceId: string }) => {};
const bridgeMock = {
  onWaitingAgentQuestions: (listener: typeof tellWaits) => {
    tellWaits = listener;
    return () => {};
  },
  readCanvasThread: vi.fn(async ({ childId }: { childId?: string }) =>
    childId ? views.child : views.main,
  ),
  sendCanvasThread: vi.fn(async () => undefined),
  readCanvasThreadQuestion: vi.fn(),
  answerCanvasThreadQuestion: vi.fn(),
  openCanvasThread: vi.fn(async () => undefined),
  linkCanvasThread: vi.fn(async () => link),
  readT3CodeConnection: vi.fn(async () => ({
    canKeep: true,
    signedInUntilMs: Date.UTC(2099, 11, 13),
    access: null,
    canAllowHere: false,
  })),
  allowDohcInT3Code: vi.fn(() => new Promise(() => {})),
  cancelAllowDohcInT3Code: vi.fn(async () => undefined),
  listT3CodeProjects: vi.fn(async () => ({ projects: [{ id: "shop", title: "Shop" }] })),
  listT3CodeModels: vi.fn(async () => ({
    providers: [
      {
        instanceId: "codex",
        name: "Codex",
        models: [
          {
            id: "test",
            name: "Test model",
            effort: { id: "reasoningEffort", values: ["low", "high"] },
          },
        ],
      },
    ],
  })),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

beforeEach(() => {
  vi.clearAllMocks();
  views.main = main;
  views.child = main;
});
afterEach(cleanup);

const thread = () =>
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <WidgetFrame title="Thread" actions={[]}>
        <CanvasThread workspaceId="home" canvasId={canvasId} link={link} drafts={new Map()} />
      </WidgetFrame>
    </WorkspaceSessionProvider>,
  );
const pick = (role: "menuitem" | "menuitemradio", name: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
  fireEvent.click(screen.getByRole(role, { name, hidden: true }));
};

it("shows only messages and the composer while a thread is at rest", async () => {
  thread();
  expect((await screen.findByRole("group", { name: "You" })).textContent).toBe("Review the shop");
  expect(screen.getByRole("group", { name: "Agent" }).textContent).toBe("The shop is ready.");
  expect(screen.queryByText("idle")).toBeNull();
  expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
    "Widget settings",
    "Send to thread",
  ]);
  pick("menuitem", "How to share");
  expect(screen.getByText(/one guest in one browser/)).toBeTruthy();
  pick("menuitem", "Open in T3 Code");
  expect(bridgeMock.openCanvasThread).toHaveBeenCalledOnce();
});

it("reads the thread again when someone comes back to dohc", async () => {
  thread();
  await screen.findByText("The shop is ready.");
  views.main = {
    ...main,
    messages: [{ id: "3", author: "user", text: "Answered in T3 Code", truncated: false }],
  };
  fireEvent.focus(window);
  expect(await screen.findByText("Answered in T3 Code")).toBeTruthy();
  cleanup();
  bridgeMock.readCanvasThread.mockRejectedValueOnce(new Error("gone"));
  thread();
  await screen.findByRole("button", { name: "Retry" });
  fireEvent.focus(window);
  expect(await screen.findByText("Answered in T3 Code")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

const reads = async (view: CanvasThreadView, childView = view) => {
  views.main = view;
  views.child = childView;
  const before = bridgeMock.readCanvasThread.mock.calls.length;
  fireEvent.focus(window);
  await waitFor(() =>
    expect(bridgeMock.readCanvasThread.mock.calls.length).toBeGreaterThan(before),
  );
  await act(async () => undefined);
};

const finishes = (at: number[], childAt: number[] = []): CanvasThreadView => ({
  ...main,
  children: [{ id: "research", title: "Check shipping", status: "idle", waiting: false }],
  finishedAtMs: { main: at, child: childAt },
});
const heard = () => {
  const calls = vi.mocked(playSound).mock.calls.map(([name]) => name);
  vi.mocked(playSound).mockClear();
  return calls;
};

it("reads the thread again when a question in this home is asked or answered elsewhere", async () => {
  views.main = { ...main, waiting: true, questionId: "q-1" };
  thread();
  await screen.findByRole("button", { name: "Answer question" });
  views.main = main;
  act(() => tellWaits({ workspaceId: "another" }));
  await act(async () => undefined);
  expect(bridgeMock.readCanvasThread).toHaveBeenCalledOnce();
  act(() => tellWaits({ workspaceId: "home" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Answer question" })).toBeNull());
});

it("sounds every finish of the linked thread and the child shown, however short its run was", async () => {
  const start = Date.now() + 1_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    // What finished before this thread was opened is old news.
    views.main = finishes([start - 1]);
    thread();
    await screen.findByText("The shop is ready.");
    await reads({ ...finishes([start - 1]), title: "Renamed" });
    expect(heard()).toEqual([]);

    // Nobody saw this run at work, and it left no new reply.
    await reads({ ...finishes([start + 1, start - 1]), messages: [] });
    expect(heard()).toEqual(["done"]);
    // One that failed or was stopped leaves no later finish.
    for (const status of ["running", "failed", "interrupted"])
      await reads({ ...finishes([start + 1]), status });
    expect(heard()).toEqual([]);
    // Another can be at work already.
    await reads({ ...finishes([start + 2, start + 1]), status: "running" });
    expect(heard()).toEqual(["done"]);

    // Opening a child replays nothing. Then either of the two sounds.
    clock.mockReturnValue(start + 10);
    views.child = finishes([start + 2], [start + 5]);
    pick("menuitemradio", "Check shipping");
    await screen.findByLabelText("Message Review the launch");
    expect(heard()).toEqual([]);
    await reads(main, finishes([start + 2], [start + 11, start + 5]));
    expect(heard()).toEqual(["done"]);
    await reads(main, finishes([start + 12], [start + 11]));
    expect(heard()).toEqual(["done"]);
    cleanup();

    // Even the first read can bring one, when it took a while.
    views.main = finishes([start + 13]);
    thread();
    await screen.findByText("The shop is ready.");
    expect(heard()).toEqual(["done"]);
  } finally {
    clock.mockRestore();
  }
});

it("sounds what finished with dohc in focus, and never what finished while it was away", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const turn = (focused: boolean, after: number) => {
    clock.mockReturnValue(start + after);
    tellFocus({ focused });
  };
  const after = (...ms: number[]) => finishes(ms.map((at) => start + at));
  try {
    thread();
    await screen.findByText("The shop is ready.");
    // This one ended just before someone left, and is read only once nobody can hear it.
    turn(false, 100);
    await reads(after(50));
    expect(heard()).toEqual([]);
    turn(true, 200);
    await reads(after(50));
    expect(heard()).toEqual(["done"]);

    // One ends while away, and someone looks in and leaves again before it is read.
    turn(false, 300);
    turn(true, 400);
    turn(false, 500);
    turn(true, 600);
    await reads(after(350, 50));
    expect(heard()).toEqual([]);

    // One ends before someone leaves, and the next while they are away.
    turn(false, 700);
    turn(true, 800);
    await reads(after(750, 650));
    expect(heard()).toEqual(["done"]);

    // Being told twice that dohc has focus is no time away.
    turn(true, 900);
    await reads(after(850));
    expect(heard()).toEqual(["done"]);
  } finally {
    clock.mockRestore();
  }
});

it("goes on reading after a failure, which stays on show, and after losing access", async () => {
  vi.useFakeTimers();
  try {
    thread();
    await act(() => vi.advanceTimersByTimeAsync(0));
    bridgeMock.readCanvasThread.mockRejectedValueOnce(new Error("gone"));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    const alert = screen.getByRole("alert");
    let answer = (_view: CanvasThreadView) => {};
    bridgeMock.readCanvasThread.mockReturnValueOnce(
      new Promise((resolve) => (answer = resolve)) as Promise<CanvasThreadView>,
    );
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(bridgeMock.readCanvasThread).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("alert")).toBe(alert);
    await act(async () => answer(finishes([Date.now() - 1_000])));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(heard()).toEqual(["done"]);

    bridgeMock.readCanvasThread.mockResolvedValueOnce({
      accessProblem: "T3 Code no longer allows this.",
    } as unknown as CanvasThreadView);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole("alert").textContent).toContain("no longer allows this");
    // A read that fails while someone is asking for access leaves their ask alone.
    fireEvent.click(screen.getByRole("button", { name: "Allow again" }));
    expect(bridgeMock.allowDohcInT3Code).toHaveBeenCalledTimes(1);
    bridgeMock.readCanvasThread.mockRejectedValueOnce(new Error("gone"));
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByRole("alert").textContent).toContain("no longer allows this");
    expect(bridgeMock.cancelAllowDohcInT3Code).not.toHaveBeenCalled();
    // Then access comes back elsewhere in dohc.
    views.main = finishes([Date.now() + 1_000]);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(heard()).toEqual(["done"]);
  } finally {
    vi.useRealTimers();
  }
});

it("settles the last reply once when a run seen here finishes, and at no other time", async () => {
  const settle = vi.fn(() => ({}) as Animation);
  Element.prototype.animate = settle;
  try {
    thread();
    await screen.findByText("The shop is ready.");
    await reads({ ...main, title: "Renamed" });
    expect(settle).not.toHaveBeenCalled();

    await reads({ ...main, status: "running" });
    await reads({ ...main, status: "failed" });
    await reads(main);
    expect(settle).not.toHaveBeenCalled();

    await reads({ ...main, status: "running" });
    await reads(main);
    expect(settle).toHaveBeenCalledOnce();
    expect(settle.mock.contexts[0]).toBe(screen.getByRole("group", { name: "Agent" }));
    await reads({ ...main });
    expect(settle).toHaveBeenCalledOnce();

    // It finished while the window was away, so nobody saw it finish.
    await reads({ ...main, status: "running" });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    // A read already on its way says the same, and doesn't bring the run back.
    await reads({ ...main, status: "running" });
    hidden.mockRestore();
    await reads(main);
    expect(settle).toHaveBeenCalledOnce();

    await reads({ ...main, status: "running" });
    document.documentElement.dataset.systemReducedMotion = "true";
    await reads(main);
    expect(settle).toHaveBeenCalledOnce();
  } finally {
    delete document.documentElement.dataset.systemReducedMotion;
    Reflect.deleteProperty(Element.prototype, "animate");
  }
});

it("shows a child that needs an answer, and says whose thread a message goes to", async () => {
  const child = { id: "research", title: "Check shipping", status: "waiting", waiting: true };
  views.main = { ...main, status: "running", children: [child] };
  views.child = { ...views.main, title: "Check shipping", status: "idle" };
  thread();
  expect(await screen.findByText("running")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Check shipping · Needs you" }));
  const composer = await screen.findByLabelText("Message Check shipping");
  expect(screen.getByText("Check shipping", { selector: "strong" })).toBeTruthy();
  fireEvent.change(composer, { target: { value: "How much?" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to thread" }));
  await waitFor(() =>
    expect(bridgeMock.sendCanvasThread).toHaveBeenCalledWith(
      expect.objectContaining({ childId: "research", message: "How much?" }),
    ),
  );
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Main thread" }).disabled).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Main thread" }));
  expect(await screen.findByLabelText("Message Review the launch")).toBeTruthy();
  pick("menuitemradio", "Check shipping");
  expect(await screen.findByLabelText("Message Check shipping")).toBeTruthy();
});

const asks: CanvasThreadView = { ...main, status: "waiting", waiting: true, questionId: "q" };
const box = () => screen.queryByRole<HTMLTextAreaElement>("textbox");

it("keeps the message someone is writing when the thread asks something, and sends it after", async () => {
  thread();
  const composer = await screen.findByRole<HTMLTextAreaElement>("textbox");
  act(() => composer.focus());
  fireEvent.change(composer, { target: { value: "Use the blue" } });
  await reads(asks);
  expect(screen.getByRole("button", { name: "Answer question" })).toBeTruthy();
  expect(box()).toBe(composer);
  expect(document.activeElement).toBe(composer);
  fireEvent.change(composer, { target: { value: "Use the blue one" } });

  // It can't go while the thread waits.
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send to thread" });
  expect(send.disabled).toBe(true);
  fireEvent.keyDown(composer, { key: "Enter" });
  await act(async () => undefined);
  expect(bridgeMock.sendCanvasThread).not.toHaveBeenCalled();

  // Unsent text keeps the box without focus too.
  act(() => composer.blur());
  expect(box()?.value).toBe("Use the blue one");

  await reads(main);
  expect(screen.queryByRole("button", { name: "Answer question" })).toBeNull();
  expect(box()).toBe(composer);
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() =>
    expect(bridgeMock.sendCanvasThread).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Use the blue one" }),
    ),
  );
});

it("keeps an empty message box only while it has focus when the thread asks something", async () => {
  thread();
  await screen.findByRole("textbox");
  await reads(asks);
  expect(box()).toBeNull();
  await reads(main);

  const composer = box()!;
  act(() => composer.focus());
  await reads(asks);
  expect(box()).toBe(composer);
  expect(document.activeElement).toBe(composer);
  act(() => composer.blur());
  expect(box()).toBeNull();
});

it("returns focus to the card when a question is left unanswered", async () => {
  const user = userEvent.setup();
  thread();
  await screen.findByRole("textbox");
  const leave = async () => {
    await user.click(screen.getByRole("button", { name: "Answer question" }));
    expect(screen.getByTestId("agent-thread-answer-dialog")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("agent-thread-answer-dialog")).toBeNull();
  };
  const button = () => screen.getByRole("button", { name: "Answer question" });

  await reads(asks);
  await leave();
  expect(document.activeElement).toBe(button());

  // The press leaves an empty box where it is, so the click lands.
  await reads(main);
  await user.click(box()!);
  await reads(asks);
  await user.pointer({ keys: "[MouseLeft>]", target: button() });
  expect(document.activeElement).toBe(box());
  await user.pointer({ keys: "[/MouseLeft]" });
  expect(box()).toBeNull();
  await user.keyboard("{Escape}");
  expect(document.activeElement).toBe(button());

  // Someone part way through a message goes back to it.
  await reads(main);
  await user.type(box()!, "Use the ");
  await reads(asks);
  await leave();
  expect(document.activeElement).toBe(box());
  await user.keyboard("blue one");
  expect(box()!.value).toBe("Use the blue one");

  await reads({ ...asks, readOnly: true, questionId: null });
  expect(box()).toBeNull();
  expect(screen.getByRole("button", { name: /Open in T3 Code/ })).toBeTruthy();
});

it("keeps the way back when a child can't be read", async () => {
  const child = { id: "research", title: "Check shipping", status: "idle", waiting: false };
  views.main = { ...main, children: [child] };
  thread();
  await screen.findByLabelText("Message Review the launch");
  bridgeMock.readCanvasThread.mockRejectedValueOnce(new Error("gone"));
  pick("menuitemradio", "Check shipping");
  expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Main thread" }));
  expect(await screen.findByLabelText("Message Review the launch")).toBeTruthy();
});

it("opens a read-only thread in T3 Code instead of taking a message", async () => {
  views.main = { ...main, readOnly: true };
  thread();
  expect(await screen.findByText("Read only")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open in T3 Code" }));
  expect(bridgeMock.openCanvasThread).toHaveBeenCalledOnce();
});

it("starts a thread from a first message, with the model and effort someone picks", async () => {
  const placed = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasThreadPicker
        workspaceId="home"
        canvasId={canvasId}
        create
        busy={false}
        setBusy={vi.fn()}
        bounds={link.bounds}
        placed={placed}
      />
    </WorkspaceSessionProvider>,
  );
  fireEvent.change(await screen.findByLabelText("First message"), {
    target: { value: "Review the shop\nStart with prices" },
  });
  const start = screen.getByRole<HTMLButtonElement>("button", { name: "Start thread" });
  await waitFor(() => expect(start.disabled).toBe(false));
  fireEvent.click(start);
  await waitFor(() => expect(placed).toHaveBeenCalledWith(link));
  const source = {
    kind: "new",
    title: "Review the shop",
    message: "Review the shop\nStart with prices",
    projectId: "shop",
    requestId: expect.any(String),
  };
  expect(bridgeMock.linkCanvasThread).toHaveBeenLastCalledWith({
    workspaceId: "home",
    canvasId,
    bounds: link.bounds,
    source,
  });
  fireEvent.change(await screen.findByLabelText("Model"), {
    target: { value: JSON.stringify(["codex", "test"]) },
  });
  fireEvent.change(screen.getByLabelText("Effort"), { target: { value: "high" } });
  fireEvent.click(start);
  await waitFor(() =>
    expect(bridgeMock.linkCanvasThread).toHaveBeenLastCalledWith(
      expect.objectContaining({
        source: {
          ...source,
          model: { instanceId: "codex", model: "test" },
          effort: { id: "reasoningEffort", value: "high" },
        },
      }),
    ),
  );
});

let canvases = 0;
/** The thread on a canvas that keeps what each widget showed. */
function seenThread() {
  const seen = new SeenCanvas("home", `threads-${(canvases += 1)}`);
  const ui = () => (
    <WorkspaceSessionProvider workspaceId="home">
      <WidgetFrame title="Thread" actions={[]}>
        <SeenWidgetProvider seen={seen} id="a">
          <CanvasThread workspaceId="home" canvasId={canvasId} link={link} drafts={new Map()} />
        </SeenWidgetProvider>
      </WidgetFrame>
    </WorkspaceSessionProvider>
  );
  const pass = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
  return {
    open: async () => {
      const view = render(ui());
      await pass();
      return view;
    },
    look: async (next: Partial<CanvasThreadView>) => {
      views.main = { ...views.main, ...next };
      fireEvent.focus(window);
      await pass();
    },
    lit: () => seen.beat("a") > 0,
    shown: () => seen.seen("a"),
  };
}
const says = (id: string, author: "user" | "agent", text: string) => ({
  id,
  author,
  text,
  truncated: false,
});

it("marks a reply once its run is over, whoever asked for it", async () => {
  const { open, look, lit } = seenThread();
  await open();
  await look({ title: "Renamed", model: "Other" });
  expect(lit()).toBe(false);
  const asked = [...main.messages, says("3", "user", "And the cart?")];
  await look({ status: "running", messages: [...asked, says("4", "agent", "Looking")] });
  // While it runs, the agent's own light says so.
  expect(lit()).toBe(false);
  await look({
    status: "completed",
    messages: [...asked, says("4", "agent", "The cart is fine.")],
  });
  expect(lit()).toBe(true);
});

it("marks a reply that came while the thread was closed, even one that says the same", async () => {
  const { open, look, lit, shown } = seenThread();
  const view = await open();
  view.unmount();
  // Only the newest messages come, so the oldest have gone.
  views.main = {
    ...main,
    messages: [says("3", "user", "Review the shop"), says("4", "agent", "The shop is ready.")],
  };
  await open();
  expect(lit()).toBe(true);
  shown();
  await look({});
  expect(lit()).toBe(false);
});

it("marks a thread that needs you, also while it is at work", async () => {
  const { open, look, lit, shown } = seenThread();
  await open();
  await look({ status: "running", waiting: true, questionId: "q" });
  expect(lit()).toBe(true);
  shown();
  await look({
    waiting: false,
    questionId: null,
    children: [{ id: "research", title: "Shipping", status: "waiting", waiting: true }],
  });
  expect(lit()).toBe(true);
});

it("shakes a message T3 Code will not take, and not one that could not be sent", async () => {
  const shaken = recordShakes();
  thread();
  const box = await screen.findByLabelText("Message Review the launch");
  // jsdom lays a textarea out inline, as no browser does.
  box.style.display = "block";
  const failsWith = async (words: string, wire = words) => {
    bridgeMock.sendCanvasThread.mockRejectedValueOnce(new Error(wire));
    fireEvent.change(box, { target: { value: "How much?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to thread" }));
    await screen.findByText(words, { exact: false });
  };
  await failsWith("T3 Code is not running.");
  expect(shaken).toEqual([]);
  await failsWith("This thread is closed.", "Error [action-refused]: This thread is closed.");
  expect(shaken).toEqual([box]);

  // One that waits for an answer takes no message until then.
  await reads(asks);
  const again = recordShakes();
  fireEvent.keyDown(box, { key: "Enter" });
  expect(again).toEqual([box]);
});

it("stays quiet for a message sent here", async () => {
  const { open, look, lit } = seenThread();
  await open();
  bridgeMock.sendCanvasThread.mockImplementationOnce(async () => {
    // An older message leaves as this one comes.
    views.main = { ...main, messages: [main.messages[1]!, says("3", "user", "How much?")] };
    return undefined;
  });
  fireEvent.change(screen.getByLabelText("Message Review the launch"), {
    target: { value: "How much? " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send to thread" }));
  await look({});
  expect(screen.getByText("How much?")).toBeTruthy();
  expect(lit()).toBe(false);
  await look({ messages: [...views.main.messages, says("4", "agent", "Ten.")] });
  expect(lit()).toBe(true);
});

it("marks what a thread ends with when it was at work the first time it was opened", async () => {
  const { open, look, lit } = seenThread();
  views.main = { ...main, status: "running" };
  await open();
  expect(lit()).toBe(false);
  await look({ status: "completed", messages: [...main.messages, says("3", "agent", "Done.")] });
  expect(lit()).toBe(true);
});

it("marks each question a thread asks, and not the answer given here", async () => {
  const { open, look, lit, shown } = seenThread();
  await open();
  await look({ waiting: true, questionId: "q1" });
  expect(lit()).toBe(true);
  shown();
  // Someone answered it in T3 Code, and the agent asks again.
  await look({ questionId: "q2" });
  expect(lit()).toBe(true);
  shown();
  bridgeMock.readCanvasThreadQuestion.mockResolvedValue({
    status: "open",
    requestId: "q2",
    questions: [
      {
        id: "size",
        header: "Size",
        question: "Which size?",
        required: false,
        multiSelect: false,
        options: [],
        allowCustomAnswer: true,
      },
    ],
  });
  let answered!: (value: { status: string }) => void;
  bridgeMock.answerCanvasThreadQuestion.mockImplementation(
    () => new Promise((done) => (answered = done)),
  );
  fireEvent.click(screen.getByRole("button", { name: "Answer question" }));
  await look({});
  fireEvent.submit(screen.getByTestId("agent-thread-answer-dialog"));
  // T3 Code shows the answer before it says that it took it.
  await look({ waiting: false, questionId: null });
  expect(lit()).toBe(false);
  await act(async () => answered({ status: "answered" }));
  await look({});
  expect(lit()).toBe(false);
  await look({ waiting: true, questionId: "q3" });
  expect(lit()).toBe(true);
});
