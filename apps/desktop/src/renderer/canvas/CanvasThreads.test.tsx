// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CanvasThreadView } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasThread, CanvasThreadPicker } from "./CanvasThreads";
import { SeenWidgetProvider } from "./ChangeGlow";
import { SeenCanvas } from "./seen";
import { WidgetFrame } from "./WidgetSettings";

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
};
const views: { main: CanvasThreadView; child: CanvasThreadView } = { main, child: main };
const bridgeMock = {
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

it("settles the last reply once when a run seen here finishes, and at no other time", async () => {
  const settle = vi.fn(() => ({}) as Animation);
  Element.prototype.animate = settle;
  const reads = async (view: CanvasThreadView) => {
    views.main = view;
    const before = bridgeMock.readCanvasThread.mock.calls.length;
    fireEvent.focus(window);
    await waitFor(() =>
      expect(bridgeMock.readCanvasThread.mock.calls.length).toBeGreaterThan(before),
    );
    await act(async () => undefined);
  };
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
