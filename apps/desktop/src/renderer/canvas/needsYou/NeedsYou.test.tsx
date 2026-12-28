// @vitest-environment jsdom
import { deferred } from "../../../testing/deferred";
import { stubDesktopBridge } from "../../desktopBridge.fixture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AgentThreadQuestionBox,
  CanvasThreadView,
  ChatDecisionRecord,
  ListOpenQuestionsResult,
  WaitingAgentQuestions,
} from "../../../ipc/bridgeContract";
import { Overlay } from "../../Overlay";
import * as motion from "../../reducedMotion";
import { messageOnScreen, watchChatsOnScreen } from "../../workbench/chatsOnScreen";
import { fitToasts } from "../../workbench/toastClearance";
import { WorkspaceSessionProvider } from "../../workspace/workspaceSession";
import { WORKSPACE_ACTIVITY_REFRESH_MAX_WAIT_MS } from "../../workspaceActivityCoalescer";
import { IconPicker } from "../../IconPicker";
import { RECHECK_MS } from "./needsYouStack";
import { RoomAnswer } from "./NeedsYouCards";
import { trackRoomAnswer } from "./trackRoomAnswer";
import {
  NeedsYou,
  UNHEARD_MS,
  useNeedsYouStore,
  type NeedsYouHome,
  type NeedsYouStores,
} from "./NeedsYou";

// Main says whether the window has focus.
vi.mock("../../windowFocus", async (original) => ({
  ...(await original<object>()),
  windowFocused: () => true,
}));

const SHOP = "3f1f6f0e-0d6c-4c52-9a55-0b6f1f6b1a01";
const LINK = "3f1f6f0e-0d6c-4c52-9a55-0b6f1f6b1a02";
type Asked = {
  id: string;
  body: string;
  options?: string[];
  askedAtMs: number;
  parentMessageId?: string;
  attachments?: { id: string; name: string; pathHint: string }[];
};

/** A home whose chats and T3 Code threads ask the person things. */
function stubHome(asked: Asked[], threads: WaitingAgentQuestions["waiting"] = [], complete = true) {
  const decisions = new Map(
    asked.map(({ id, options }): [string, ChatDecisionRecord] => [
      id,
      { threadId: "t", messageId: id, state: "open", atMs: 1, ...(options ? { options } : {}) },
    ]),
  );
  const activity = new Set<
    (event: { workspaceId: string; chatChanged?: true; paths?: string[] }) => void
  >();
  type CollectionListener = (event: { workspaceId: string; datasetId: string }) => void;
  const collections = {
    records: new Set<CollectionListener>(),
    rules: new Set<CollectionListener>(),
  };
  const listen = (kind: keyof typeof collections) => (listener: CollectionListener) => {
    collections[kind].add(listener);
    return () => collections[kind].delete(listener);
  };
  const waits = new Set<(event: WaitingAgentQuestions) => void>();
  const home = { waiting: threads, revision: 1, complete };
  const message = (id: string, body: string, authorKind: "agent" | "human") => ({
    id,
    threadId: "t",
    presentation: { kind: "unknown" },
    authorKind,
    authorDisplayName: authorKind === "agent" ? "Nova" : "Me",
    body,
    createdAtMs: 1,
  });
  const read = (): WaitingAgentQuestions => ({ workspaceId: "home", ...home });
  const resolve = (messageId: string, chosenOption?: string) =>
    decisions.set(messageId, {
      ...decisions.get(messageId)!,
      state: "resolved",
      ...(chosenOption ? { chosenOption } : {}),
    });
  const desktop = {
    platform: "win32",
    describeWorkReferences: vi.fn<() => Promise<unknown>>(),
    dataset: vi.fn<(input: { action: string }) => Promise<unknown>>(),
    listOpenQuestions: vi.fn(async (): Promise<ListOpenQuestionsResult> => ({
      truncated: false,
      questions: asked
        .filter(({ id }) => decisions.get(id)?.state === "open")
        .map(({ id, askedAtMs }) => ({
          workspaceId: "home",
          threadId: "t",
          messageId: id,
          askedAtMs,
          channelId: "room",
          lane: "chat",
        })),
    })),
    readWaitingAgentQuestions: vi.fn(async () => read()),
    listChatMessages: vi.fn(async () => ({
      messages: asked.map(({ id, body, parentMessageId, attachments }) => ({
        ...message(id, body, "agent"),
        ...(parentMessageId ? { parentMessageId } : {}),
        ...(attachments ? { attachments } : {}),
      })),
    })),
    listChatThreadDecisions: vi.fn(async () => ({ decisions: [...decisions.values()] })),
    sendChatMessage: vi.fn(
      async (input: {
        body: string;
        resolves: { messageId: string; chosenOption?: string }[];
      }): Promise<unknown> => {
        for (const { messageId, chosenOption } of input.resolves) resolve(messageId, chosenOption);
        return { message: message("reply", input.body, "human") };
      },
    ),
    resolveChatDecision: vi.fn(async (input: { messageId: string }) => {
      resolve(input.messageId);
      return {};
    }),
    readCanvasThreadQuestion: vi.fn(async (): Promise<AgentThreadQuestionBox> => ({
      status: "open",
      requestId: "q-1",
      questions: [
        {
          id: "branch",
          header: "",
          question: "Which branch should I use?",
          options: [
            { label: "Rebase", description: "Replay your commits", value: "rebase" },
            { label: "Merge", description: "", value: "merge" },
          ],
          multiSelect: false,
          allowCustomAnswer: false,
          required: true,
        },
      ],
    })),
    readCanvasThread: vi.fn(async (): Promise<Partial<CanvasThreadView>> => ({ messages: [] })),
    answerCanvasThreadQuestion: vi.fn(async () => ({ status: "answered" as const })),
    readAgentThreadQuestion: vi.fn(async () => words("What should it be called?")),
    answerAgentThreadQuestion: vi.fn(async () => ({ status: "answered" as const })),
    openCanvasThread: vi.fn(async () => undefined),
    onCollectionRecordsChanged: listen("records"),
    onCollectionRulesChanged: listen("rules"),
    onWorkspaceActivity: (
      listener: (event: { workspaceId: string; chatChanged?: true; paths?: string[] }) => void,
    ) => {
      activity.add(listener);
      return () => activity.delete(listener);
    },
    onWaitingAgentQuestions: (listener: (event: WaitingAgentQuestions) => void) => {
      waits.add(listener);
      return () => waits.delete(listener);
    },
  };
  stubDesktopBridge(desktop);
  const changed = (what: { chatChanged?: true; paths?: string[] }) =>
    act(async () => {
      for (const listener of activity) listener({ workspaceId: "home", ...what });
    });
  return {
    desktop,
    changed,
    collectionChanged(kind: keyof typeof collections, workspaceId = "home") {
      act(() => {
        for (const listener of collections[kind]) listener({ workspaceId, datasetId: "trip" });
      });
    },
    async answeredElsewhere(id: string, option?: string) {
      resolve(id, option);
      await changed({ chatChanged: true });
    },
    async threadsChange(waiting: WaitingAgentQuestions["waiting"], complete = true) {
      home.waiting = waiting;
      home.complete = complete;
      home.revision += 1;
      await act(async () => {
        for (const listener of waits) listener(read());
      });
    },
  };
}

const went = { openChat: vi.fn(), openWidget: vi.fn(), openPath: vi.fn() };
const report = vi.fn();
// What the window holds, until dohc restarts.
let stores: NeedsYouStores = new Map();
function List({
  behind = false,
  place,
  tabs,
  guide,
}: {
  behind?: boolean;
  place?: string;
  tabs?: boolean;
  guide?: NeedsYouHome["guide"];
}) {
  const store = useNeedsYouStore("home", report, stores);
  const home: NeedsYouHome = {
    workspaceId: "home",
    report,
    notice: vi.fn(),
    canvasOf: () => ({ id: SHOP, title: "Shop" }),
    ...went,
    guide,
  };
  return (
    <NeedsYou key={place} home={home} store={store} behind={behind}>
      {tabs
        ? ({ badge, panel }) => (
            <>
              {badge()}
              {badge({ id: SHOP, title: "Shop" })}
              {panel}
            </>
          )
        : undefined}
    </NeedsYou>
  );
}
const show = () =>
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <List />
    </WorkspaceSessionProvider>,
  );
const count = () => screen.findByTestId("needs-you-count");
async function openList() {
  fireEvent.click(await count());
  return within(await screen.findByTestId("needs-you"));
}

const STOCK: Asked = {
  id: "stock",
  body: "How many mugs should I order?",
  options: ["20", "50"],
  askedAtMs: 1,
};
const NAME: Asked = { id: "name", body: "What should the fair canvas be called?", askedAtMs: 2 };
const branch = {
  id: "wait-1",
  source: { from: "widget" as const, canvasId: SHOP, linkId: LINK },
  title: "Fix the checkout",
  requestId: "q-1",
  sinceMs: 3,
};

afterEach(() => {
  cleanup();
  stores = new Map();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

it("absorbs waiting questions on the first complete T3 read, then marks only new arrivals", async () => {
  const home = stubHome([STOCK], [], false);
  const pop = vi.spyOn(motion, "popMark");
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <List tabs />
    </WorkspaceSessionProvider>,
  );
  const total = await count();
  await home.threadsChange([branch], false);
  await waitFor(() => expect(total.textContent).toBe("2"));
  expect(pop).not.toHaveBeenCalled();
  const older = { ...branch, id: "older", requestId: "older" };
  await home.threadsChange([branch, older]);
  await waitFor(() => expect(total.textContent).toBe("3"));
  expect(pop).not.toHaveBeenCalled();
  const next = { ...branch, id: "new", requestId: "new" };
  await home.threadsChange([branch, older, next]);
  await waitFor(() => expect(total.textContent).toBe("4"));
  await home.threadsChange([next, older, branch]);
  expect(pop).toHaveBeenCalledExactlyOnceWith(total.querySelector("b"));
});

it("marks a T3 choice on input without replaying it on reopen", async () => {
  stubHome([], [branch]);
  show();
  const list = await openList();
  const radio = await list.findByRole("radio", { name: /Rebase/u });
  const pop = vi.spyOn(motion, "popMark");
  fireEvent.click(radio);
  expect(pop).toHaveBeenCalledExactlyOnceWith(radio);
  closeList();
  const reopened = await openList();
  expect((await reopened.findByRole<HTMLInputElement>("radio", { name: /Rebase/u })).checked).toBe(
    true,
  );
  expect(pop).toHaveBeenCalledTimes(1);
});

it("visits a placed question, leaving the home list closed and the questions waiting", async () => {
  stubHome([STOCK], [branch]);
  const guide = vi.fn(() => true);
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <List tabs guide={guide} />
    </WorkspaceSessionProvider>,
  );
  const badge = await screen.findByRole("button", { name: "Shop · 2 questions need you" });
  fireEvent.click(badge);
  expect(guide).toHaveBeenCalledWith([
    expect.objectContaining({ messageId: "stock" }),
    expect.objectContaining({ requestId: "q-1" }),
  ]);
  expect(screen.queryByTestId("needs-you")).toBeNull();
  await openList();
  fireEvent.click(badge);
  expect(screen.queryByTestId("needs-you")).toBeNull();
  expect(badge.textContent).toBe("2");
});

it("carries a saved Room answer into review and blocks a second post", async () => {
  const { desktop } = stubHome([STOCK]);
  show();
  await count();
  const store = stores.get("home")!;
  const question = store.stack.view().pending[0]!;
  if (question.kind !== "chat") throw new Error("Expected Room question");
  const { id, threadId, messageId } = question;
  const track = trackRoomAnswer(store, vi.fn());
  const send = { threadId, body: "20", resolves: [{ messageId, chosenOption: "20" }] };
  const finish = track(send)!;
  expect(store.sends.of(id).sending).toBe(true);
  expect(track(send)).toBeNull();
  act(() =>
    finish({
      message: { threadId, id: "saved" },
      failure: "busy",
      resolveFailures: [{ messageId, failure: "busy" }],
    }),
  );
  expect(store.sends.of(id).sending).toBe(false);
  expect(track(send)).toBeNull();
  const list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-mark-again"));
  await waitFor(() =>
    expect(desktop.resolveChatDecision).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedByMessageId: "saved", chosenOption: "20" }),
    ),
  );
  expect(desktop.sendChatMessage).not.toHaveBeenCalled();
});

it("returns a saved reply to its widget and retries just the resolution", async () => {
  const { desktop } = stubHome([STOCK]);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    resolveFailures: [{ messageId: "stock", failure: "Busy" }],
  });
  show();
  const list = await openList();
  fireEvent.click(await list.findByRole("button", { name: /^20/u }));
  fireEvent.click(list.getByTestId("needs-you-poll-send"));
  await list.findByTestId("needs-you-mark-again");
  closeList();
  const store = stores.get("home")!;
  const question = store.stack.view().pending[0]!;
  const close = vi.fn();
  const home: NeedsYouHome = {
    workspaceId: "home",
    report,
    notice: vi.fn(),
    canvasOf: () => ({ id: SHOP, title: "Shop" }),
    ...went,
  };
  const ui = () => (
    <WorkspaceSessionProvider workspaceId="home">
      <article className="cv-card">
        <button className="cv-grip">Title</button>
        <RoomAnswer
          revision={0}
          question={{ ...question }}
          store={store}
          home={home}
          close={close}
        />
      </article>
    </WorkspaceSessionProvider>
  );
  const panel = render(ui());
  const retry = await screen.findByTestId("needs-you-mark-again");
  expect(document.activeElement).toBe(retry);
  const title = screen.getByText("Title");
  act(() => title.focus());
  panel.rerender(ui());
  expect(document.activeElement).toBe(retry);
  fireEvent.click(retry);
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(document.activeElement).toBe(title);
  expect(desktop.sendChatMessage).toHaveBeenCalledTimes(1);
  expect(desktop.resolveChatDecision).toHaveBeenCalledTimes(1);
});

it("keeps an unfinished Room answer on screen when the question ends elsewhere", async () => {
  stubHome([NAME]);
  show();
  await count();
  const store = stores.get("home")!;
  const question = store.stack.view().pending[0]!;
  store.drafts.setChat(question.id, { text: "Before the opening" });
  const home: NeedsYouHome = {
    workspaceId: "home",
    report,
    notice: vi.fn(),
    canvasOf: () => ({ id: SHOP, title: "Shop" }),
    ...went,
  };
  const close = vi.fn();
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <RoomAnswer revision={0} question={question} store={store} home={home} close={close} />
    </WorkspaceSessionProvider>,
  );
  const field = await screen.findByDisplayValue("Before the opening");
  act(() => field.focus());
  act(() => store.stack.ended(question.id, true));
  expect(screen.getByText("Before the opening").tagName).toBe("BLOCKQUOTE");
  expect(close).not.toHaveBeenCalled();
  const done = screen.getByRole("button", { name: "Close" });
  expect(document.activeElement).toBe(done);
  fireEvent.click(done);
  expect(close).toHaveBeenCalledOnce();
  expect(store.stack.view().unsent).toBe(0);
});

it("shows nothing while nothing waits", async () => {
  const { desktop } = stubHome([]);
  show();
  await waitFor(() => expect(desktop.readWaitingAgentQuestions).toHaveBeenCalled());
  await act(async () => undefined);
  expect(screen.queryByTestId("needs-you-count")).toBeNull();
});

it("finishes a canvas without pulling in a question that only the home can place", async () => {
  stubHome(
    [STOCK],
    [{ ...branch, source: { from: "room", chatThreadId: "other", agentId: "nova" } }],
  );
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <List tabs />
    </WorkspaceSessionProvider>,
  );
  const total = await count();
  await waitFor(() => expect(total.textContent).toBe("2"));
  fireEvent.click(screen.getByRole("button", { name: "Shop · 1 question needs you" }));
  fireEvent.click(await screen.findByRole("button", { name: /^20/u }));
  fireEvent.click(screen.getByTestId("needs-you-poll-send"));
  await screen.findByText("All clear");
  expect(screen.queryByTestId("canvas-needs-you")).toBeNull();
  expect(total.textContent).toBe("1");
  fireEvent.click(total);
  await screen.findByText("What should it be called?");
});

const TEA = "A".repeat(43);
const DINNER = "B".repeat(43);
const booking = { ...NAME, body: `Keep the tea ceremony? @[work:${TEA}]` };
const cancellation =
  "Cancel by 12 May at noon for a full refund. Later changes are non-refundable.";
const tea = {
  id: "tea",
  version: 2,
  values: {
    id: "tea",
    title: "Camellia Flower",
    date: "2027-05-14",
    time: "12:00–12:45",
    status: "Confirmed",
    cancellation,
    secret: "Private note",
  },
};
const bookingRead = {
  kind: "description",
  dataset: {
    datasetId: "trip",
    name: "Kyoto",
    revision: 4,
    revisionSha256: "f".repeat(64),
    tables: [
      {
        tableId: "bookings",
        name: "Bookings",
        primaryKeyFieldId: "id",
        fields: Object.keys(tea.values).map((fieldId) => ({
          fieldId,
          name: fieldId,
          type: "text",
          ...(fieldId === "id" ? { generated: "record-id" } : {}),
        })),
      },
    ],
    operations: [
      {
        tableId: "bookings",
        operationId: "list",
        kind: "read",
        readOnly: true,
        fieldIds: ["id", "title", "date", "time", "status", "cancellation"],
      },
    ],
  },
};
function stubBookings(questions = [booking]) {
  const home = stubHome(questions);
  home.desktop.describeWorkReferences.mockResolvedValue({
    links: [
      {
        reference: TEA,
        kind: "data",
        label: "Bookings",
        open: {
          to: "data",
          datasetId: "trip",
          datasetPath: "Bookings/dataset.json",
          tableId: "bookings",
          recordId: "tea",
        },
      },
    ],
  });
  home.desktop.dataset.mockImplementation(async ({ action }) =>
    action === "describe"
      ? bookingRead
      : {
          kind: "invoked",
          result: { rows: [tea], nextCursor: null },
        },
  );
  return home;
}

it("checks only the chosen Room link in place, keeping the source out of the draft and reply", async () => {
  const { desktop } = stubBookings([
    { ...booking, body: `${booking.body} Or dinner @[work:${DINNER}]?` },
  ]);
  show();
  const list = await openList();
  const answer = await list.findByTestId<HTMLTextAreaElement>("needs-you-answer");
  expect(document.activeElement).toBe(answer);
  fireEvent.change(answer, { target: { value: "Keep tea" } });
  const details = list.getByRole("button", { name: "Details 1" });
  expect(desktop.describeWorkReferences).not.toHaveBeenCalled();
  fireEvent.click(details);
  await list.findByText("Camellia Flower");
  expect(desktop.describeWorkReferences).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    references: [TEA],
  });
  expect(desktop.dataset).toHaveBeenCalledTimes(2);
  expect(desktop.dataset).toHaveBeenLastCalledWith(
    expect.objectContaining({
      workspaceId: "home",
      action: "invoke",
      operationId: "list",
      expectedDatasetId: "trip",
      input: { limit: 1, filters: [{ fieldId: "id", value: "tea" }] },
    }),
  );
  for (const text of ["12:00–12:45", "Confirmed", cancellation])
    expect(list.getByText(text)).toBeTruthy();
  expect(list.queryByText("Private note")).toBeNull();
  expect(JSON.stringify(Object.values(localStorage))).not.toContain("Camellia");
  fireEvent.click(list.getByRole("button", { name: "Details 2" }));
  await list.findByText("Unavailable");
  expect(list.queryByText("Camellia Flower")).toBeNull();
  expect(details.getAttribute("aria-expanded")).toBe("false");
  expect(desktop.dataset).toHaveBeenCalledTimes(2);
  expect(answer.value).toBe("Keep tea");
  fireEvent.click(list.getByTestId("needs-you-send"));
  await list.findByText("All clear");
  expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    threadId: "t",
    parentMessageId: "name",
    body: "Keep tea",
    resolves: [{ messageId: "name" }],
  });
  for (const move of Object.values(went)) expect(move).not.toHaveBeenCalled();
});

it("retires the linked record on refresh, including when access is refused or the record is gone", async () => {
  const { desktop, changed } = stubBookings();
  show();
  const list = await openList();
  const answer = await list.findByTestId<HTMLTextAreaElement>("needs-you-answer");
  fireEvent.change(answer, { target: { value: "Checking" } });
  const details = list.getByRole("button", { name: "Details" });
  fireEvent.click(details);
  await list.findByText("Confirmed");
  const refresh = deferred<unknown>();
  desktop.dataset.mockReturnValueOnce(refresh.promise);
  await changed({ paths: ["Bookings/dataset.json"] });
  await waitFor(() => expect(list.queryByText("Confirmed")).toBeNull());
  refresh.reject(new Error("Permission denied: private detail"));
  await list.findByText("Unavailable");
  expect(list.queryByText(/private detail/u)).toBeNull();
  fireEvent.click(details);
  expect(list.queryByRole("region", { name: "Linked work" })).toBeNull();
  desktop.dataset.mockResolvedValueOnce(bookingRead).mockResolvedValueOnce({
    kind: "invoked",
    result: { rows: [], nextCursor: null },
  });
  fireEvent.click(details);
  await list.findByText("Unavailable");
  expect(list.queryByText("Camellia Flower")).toBeNull();
  expect(answer.value).toBe("Checking");
  expect(answer.isConnected).toBe(true);
});

it("refreshes expanded evidence once per burst of edits without moving the answer caret", async () => {
  const { desktop, collectionChanged } = stubBookings();
  show();
  const list = await openList();
  const details = await list.findByRole("button", { name: "Details" });
  fireEvent.click(details);
  await list.findByText("Confirmed");
  const answer = list.getByTestId<HTMLTextAreaElement>("needs-you-answer");
  answer.focus();
  fireEvent.change(answer, { target: { value: "Keep tea" } });
  answer.setSelectionRange(4, 4);
  const edited = { ...tea, values: { ...tea.values, status: "Rescheduled" } };
  desktop.dataset.mockResolvedValueOnce(bookingRead).mockResolvedValueOnce({
    kind: "invoked",
    result: { rows: [edited], nextCursor: null },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const settle = () =>
    act(async () => vi.advanceTimersByTime(WORKSPACE_ACTIVITY_REFRESH_MAX_WAIT_MS));
  try {
    collectionChanged("records", "away");
    await settle();
    expect(desktop.describeWorkReferences).toHaveBeenCalledTimes(1);
    collectionChanged("records");
    collectionChanged("records");
    await settle();
    expect(list.queryByText("Confirmed")).toBeNull();
    expect(list.getByText("Rescheduled")).toBeTruthy();
    expect(desktop.describeWorkReferences).toHaveBeenCalledTimes(2);
    expect(desktop.listOpenQuestions).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(answer);
    expect(answer.value).toBe("Keep tea");
    expect(answer.selectionStart).toBe(4);

    collectionChanged("records");
    fireEvent.click(details);
    collectionChanged("rules");
    await settle();
    expect(desktop.describeWorkReferences).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["records", "rules"] as const)(
  "withdraws stale evidence when a %s notification reveals deletion or lost access",
  async (kind) => {
    const { desktop, collectionChanged } = stubBookings();
    show();
    const list = await openList();
    fireEvent.click(await list.findByRole("button", { name: "Details" }));
    await list.findByText("Confirmed");
    if (kind === "rules") desktop.dataset.mockRejectedValueOnce(new Error("Permission denied"));
    else {
      desktop.dataset.mockResolvedValueOnce(bookingRead).mockResolvedValueOnce({
        kind: "invoked",
        result: { rows: [], nextCursor: null },
      });
    }
    collectionChanged(kind);
    expect(list.queryByText("Confirmed")).toBeNull();
    await list.findByText("Unavailable");
    expect(list.queryByText("Camellia Flower")).toBeNull();
  },
);

it("drops an old result after Skip, even when the next question mentions the same source", async () => {
  const { desktop } = stubBookings([{ ...STOCK, body: booking.body }, booking]);
  const pending = deferred<unknown>();
  desktop.dataset.mockResolvedValueOnce(bookingRead).mockReturnValueOnce(pending.promise);
  show();
  const list = await openList();
  fireEvent.click(await list.findByRole("button", { name: "Details" }));
  await waitFor(() => expect(desktop.dataset).toHaveBeenCalledTimes(2));
  fireEvent.click(list.getByTestId("needs-you-skip"));
  await list.findByTestId("needs-you-answer");
  await act(async () =>
    pending.resolve({ kind: "invoked", result: { rows: [tea], nextCursor: null } }),
  );
  expect(list.queryByText("Camellia Flower")).toBeNull();
  expect(list.getByRole("button", { name: "Details" }).getAttribute("aria-expanded")).toBe("false");
  expect(desktop.describeWorkReferences).toHaveBeenCalledTimes(1);
});

it("retires evidence when the shown workspace changes and never reads the old link there", async () => {
  const { desktop } = stubBookings();
  const view = show();
  const list = await openList();
  fireEvent.click(await list.findByRole("button", { name: "Details" }));
  await list.findByText("Confirmed");
  view.rerender(
    <WorkspaceSessionProvider workspaceId="away">
      <List />
    </WorkspaceSessionProvider>,
  );
  await list.findByTestId("needs-you-answer");
  expect(list.queryByText("Confirmed")).toBeNull();
  expect(list.queryByRole("button", { name: "Details" })).toBeNull();
  expect(desktop.describeWorkReferences).toHaveBeenCalledTimes(1);
});

it("withdraws the details if the question list no longer verifies this home", async () => {
  const { desktop, changed } = stubBookings();
  show();
  const list = await openList();
  fireEvent.click(await list.findByRole("button", { name: "Details" }));
  await list.findByText("Confirmed");
  desktop.listOpenQuestions.mockResolvedValue({
    truncated: false,
    questions: [
      {
        workspaceId: "away",
        threadId: "t",
        messageId: booking.id,
        askedAtMs: 2,
        channelId: "room",
        lane: "chat",
      },
    ],
  });
  await changed({ chatChanged: true });
  await list.findByTestId("needs-you-sources-failed");
  expect(list.queryByText("Confirmed")).toBeNull();
  expect(list.queryByRole("button", { name: "Details" })).toBeNull();
  expect(desktop.describeWorkReferences).toHaveBeenCalledTimes(1);
});

it.each([
  { datasetId: "other" },
  { operations: [{ ...bookingRead.dataset.operations[0], readOnly: false }] },
  { operations: [{ ...bookingRead.dataset.operations[0], fieldIds: ["title"] }] },
])(
  "never invokes a different list or an operation that cannot read this record (%#)",
  async (change) => {
    const { desktop } = stubBookings();
    desktop.dataset.mockResolvedValue({
      ...bookingRead,
      dataset: { ...bookingRead.dataset, ...change },
    });
    show();
    const list = await openList();
    fireEvent.click(await list.findByRole("button", { name: "Details" }));
    await list.findByText("Unavailable");
    expect(desktop.dataset).toHaveBeenCalledTimes(1);
  },
);

it("leaves code examples and T3 Code text alone, even when they contain a work token", async () => {
  const { desktop } = stubHome([{ ...NAME, body: `Example: \`@[work:${TEA}]\`` }], [branch]);
  desktop.readCanvasThread.mockResolvedValue({
    messages: [{ id: "last", author: "agent", text: booking.body, truncated: false }],
  });
  show();
  const list = await openList();
  await list.findByTestId("needs-you-answer");
  expect(list.queryByRole("button", { name: "Details" })).toBeNull();
  fireEvent.click(list.getByTestId("needs-you-skip"));
  expect((await list.findByTestId("needs-you-before")).textContent).toBe(booking.body);
  expect(list.queryByRole("button", { name: "Details" })).toBeNull();
  expect(desktop.describeWorkReferences).not.toHaveBeenCalled();
});

it("takes one answer after another from chats and T3 Code, and never moves the canvas itself", async () => {
  const { desktop } = stubHome([STOCK], [branch]);
  show();
  await waitFor(async () => expect((await count()).textContent).toContain("2"));
  const list = await openList();
  expect(await list.findByText(STOCK.body)).toBeTruthy();
  fireEvent.click(await list.findByText("50"));
  fireEvent.click(list.getByTestId("needs-you-poll-send"));
  await waitFor(() =>
    expect(desktop.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        body: "50",
        resolves: [{ messageId: "stock", chosenOption: "50" }],
      }),
    ),
  );
  expect(await list.findByText("Which branch should I use?")).toBeTruthy();
  fireEvent.click(list.getByRole("radio", { name: /Rebase/u }));
  fireEvent.click(list.getByRole("button", { name: "Answer" }));
  await waitFor(() =>
    expect(desktop.answerCanvasThreadQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "q-1", answers: { branch: "rebase" } }),
    ),
  );
  expect(await list.findByText("All clear")).toBeTruthy();
  for (const move of Object.values(went)) expect(move).not.toHaveBeenCalled();
});

it("keeps a choice and its note through restart and a failed send, then only retries the mark", async () => {
  const { desktop } = stubHome([STOCK]);
  const first = show();
  let list = await openList();
  fireEvent.click(await list.findByText("50"));
  fireEvent.click(list.getByRole("button", { name: "Add a note" }));
  const note = list.getByRole("textbox", { name: "Note for this choice" });
  expect(document.activeElement).toBe(note);
  fireEvent.keyDown(note, { key: "1" });
  fireEvent.change(note, { target: { value: "Keep 10 for Friday" } });
  fireEvent.keyDown(note, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(note, { key: "Enter", isComposing: true });
  expect(desktop.sendChatMessage).not.toHaveBeenCalled();
  first.unmount();
  stores = new Map();
  show();
  list = await openList();
  const restored = await list.findByDisplayValue("Keep 10 for Friday");
  expect(list.getByRole("button", { name: "50" }).dataset.chosen).toBe("true");
  desktop.sendChatMessage.mockRejectedValueOnce(new Error("Busy"));
  fireEvent.keyDown(restored, { key: "Enter" });
  await list.findByTestId("needs-you-failure");
  expect(list.getByDisplayValue("Keep 10 for Friday")).toBe(restored);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    resolveFailures: [{ messageId: "stock", failure: "Busy" }],
  });
  fireEvent.click(list.getByTestId("needs-you-poll-send"));
  fireEvent.click(await list.findByTestId("needs-you-mark-again"));
  await list.findByText("All clear");
  expect(desktop.sendChatMessage).toHaveBeenCalledTimes(2);
  for (const [input] of desktop.sendChatMessage.mock.calls) {
    expect(input.body).toBe("50\n\nKeep 10 for Friday");
    expect(input.resolves).toEqual([{ messageId: "stock", chosenOption: "50" }]);
  }
  expect(desktop.resolveChatDecision).toHaveBeenCalledWith(
    expect.objectContaining({
      messageId: "stock",
      chosenOption: "50",
      resolvedByMessageId: "reply",
    }),
  );
});

it("never attaches a custom answer or a previous choice's note to another choice", async () => {
  const { desktop } = stubHome([STOCK]);
  show();
  const list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-poll-other"));
  fireEvent.change(list.getByTestId("needs-you-poll-other-input"), { target: { value: "30" } });
  fireEvent.click(list.getByText("20"));
  fireEvent.click(list.getByRole("button", { name: "Add a note" }));
  fireEvent.change(list.getByLabelText("Note for this choice"), { target: { value: "For today" } });
  fireEvent.click(list.getByText("50"));
  expect(list.queryByRole("textbox")).toBeNull();
  fireEvent.click(list.getByTestId("needs-you-poll-send"));
  await list.findByText("All clear");
  expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "50", resolves: [{ messageId: "stock", chosenOption: "50" }] }),
  );
});

it("restores each choice's note and the custom reply independently, then sends only the selected one", async () => {
  const { desktop } = stubHome([STOCK]);
  const first = show();
  let list = await openList();
  fireEvent.click(await list.findByText("20"));
  fireEvent.click(list.getByText("Add a note"));
  fireEvent.change(list.getByLabelText("Note for this choice"), { target: { value: "For today" } });
  fireEvent.click(list.getByText("50"));
  fireEvent.click(list.getByText("Add a note"));
  fireEvent.change(list.getByLabelText("Note for this choice"), {
    target: { value: "For Friday" },
  });
  fireEvent.click(list.getByText("20"));
  expect(list.queryByDisplayValue("For today")).toBeTruthy();
  fireEvent.click(list.getByText("20"));
  expect(list.queryByRole("textbox")).toBeNull();
  fireEvent.click(list.getByText("20"));
  expect(list.queryByDisplayValue("For today")).toBeTruthy();
  fireEvent.click(list.getByTestId("needs-you-poll-other"));
  fireEvent.change(list.getByTestId("needs-you-poll-other-input"), { target: { value: "30" } });
  first.unmount();
  stores = new Map();
  show();
  list = await openList();
  await list.findByDisplayValue("30");
  fireEvent.click(list.getByText("50"));
  expect(list.getByDisplayValue("For Friday")).toBeTruthy();
  fireEvent.click(list.getByTestId("needs-you-poll-cancel"));
  fireEvent.click(list.getByTestId("needs-you-poll-other"));
  expect(list.getByDisplayValue("30")).toBeTruthy();
  fireEvent.click(list.getByText("20"));
  expect(list.getByDisplayValue("For today")).toBeTruthy();
  fireEvent.click(list.getByTestId("needs-you-poll-send"));
  await list.findByText("All clear");
  expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      body: "20\n\nFor today",
      resolves: [{ messageId: "stock", chosenOption: "20" }],
    }),
  );
});

it.each(["before sending", "during the send", "after the mark failed"])(
  "recovers every unsent alternative separately when someone else answers %s",
  async (when) => {
    const home = stubHome([STOCK]);
    show();
    const list = await openList();
    fireEvent.click(await list.findByTestId("needs-you-poll-other"));
    fireEvent.change(list.getByTestId("needs-you-poll-other-input"), { target: { value: "30" } });
    fireEvent.click(list.getByText("20"));
    fireEvent.click(list.getByText("Add a note"));
    fireEvent.change(list.getByLabelText("Note for this choice"), {
      target: { value: "For today" },
    });
    fireEvent.click(list.getByText("50"));
    fireEvent.click(list.getByText("Add a note"));
    fireEvent.change(list.getByLabelText("Note for this choice"), {
      target: { value: "For Friday" },
    });
    const sent = deferred<unknown>();
    const message = { id: "reply", threadId: "t" };
    if (when !== "before sending") {
      home.desktop.sendChatMessage.mockReturnValueOnce(sent.promise);
      fireEvent.click(list.getByTestId("needs-you-poll-send"));
      if (when === "after the mark failed") {
        await act(async () =>
          sent.resolve({
            message,
            resolveFailures: [{ messageId: "stock", failure: "Busy" }],
          }),
        );
        await list.findByTestId("needs-you-mark-again");
      }
    }
    await home.answeredElsewhere("stock", "20");
    if (when === "during the send") {
      await act(async () =>
        sent.resolve({
          message,
          resolved: [{ messageId: "stock", resolvedByMessageId: "other" }],
        }),
      );
    }
    await list.findByText("Already answered: 20");
    expect(list.getByText("20 For today").textContent).toBe("20\n\nFor today");
    expect(list.getByText("30").textContent).toBe("30");
    if (when === "before sending") {
      expect(list.getByText("50 For Friday").textContent).toBe("50\n\nFor Friday");
      expect(home.desktop.sendChatMessage).not.toHaveBeenCalled();
    } else {
      expect(list.queryByText(/For Friday/u)).toBeNull();
      expect(home.desktop.sendChatMessage).toHaveBeenCalledTimes(1);
    }
  },
);

it("recovers a custom draft if someone else answers while declining", async () => {
  const home = stubHome([STOCK]);
  show();
  const list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-poll-other"));
  fireEvent.change(list.getByTestId("needs-you-poll-other-input"), { target: { value: "30" } });
  const sent = deferred<unknown>();
  home.desktop.sendChatMessage.mockReturnValueOnce(sent.promise);
  fireEvent.click(list.getByTestId("needs-you-poll-decline"));
  await home.answeredElsewhere("stock", "20");
  await act(async () =>
    sent.resolve({
      message: { id: "reply", threadId: "t" },
      resolved: [{ messageId: "stock", resolvedByMessageId: "other" }],
    }),
  );
  await list.findByText("Already answered: 20");
  expect(list.getByText("30")).toBeTruthy();
});

it("leaves a note visible on Escape and keeps it out of a custom answer", async () => {
  const { desktop } = stubHome([STOCK]);
  show();
  const list = await openList();
  fireEvent.click(await list.findByText("50"));
  fireEvent.click(list.getByRole("button", { name: "Add a note" }));
  const note = list.getByLabelText("Note for this choice");
  fireEvent.change(note, { target: { value: "For today" } });
  fireEvent.keyDown(note, { key: "Escape" });
  expect(document.activeElement).toBe(list.getByTestId("needs-you-poll-send"));
  expect(list.getByDisplayValue("For today")).toBe(note);
  fireEvent.click(list.getByTestId("needs-you-poll-other"));
  const custom = list.getByTestId<HTMLTextAreaElement>("needs-you-poll-other-input");
  expect(custom.value).toBe("");
  fireEvent.change(custom, { target: { value: "30" } });
  fireEvent.keyDown(custom, { key: "Enter" });
  await list.findByText("All clear");
  expect(desktop.sendChatMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: "30", resolves: [{ messageId: "stock" }] }),
  );
});

it("keeps a written answer when it's skipped, and after dohc restarts", async () => {
  stubHome([NAME, STOCK]);
  const first = show();
  let list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-skip"));
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair 20" } });
  fireEvent.click(list.getByTestId("needs-you-skip"));
  fireEvent.click(await list.findByTestId("needs-you-unskip"));
  fireEvent.click(await list.findByTestId("needs-you-skip"));
  expect((await list.findByTestId<HTMLTextAreaElement>("needs-you-answer")).value).toBe("Fair 20");

  first.unmount();
  stores = new Map();
  show();
  list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-skip"));
  expect((await list.findByTestId<HTMLTextAreaElement>("needs-you-answer")).value).toBe("Fair 20");
});

it("says a question was answered elsewhere instead of putting another in its place", async () => {
  const home = stubHome([STOCK, NAME]);
  show();
  const list = await openList();
  await list.findByText(STOCK.body);
  await home.answeredElsewhere("stock", "20");
  expect(await list.findByText("Already answered: 20")).toBeTruthy();
  expect(list.getByText(STOCK.body)).toBeTruthy();
  fireEvent.click(list.getByTestId("needs-you-next"));
  expect(await list.findByText(NAME.body)).toBeTruthy();
});

it("only marks the question again when the answer was sent and the mark failed", async () => {
  const { desktop } = stubHome([NAME]);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    resolveFailures: [{ messageId: "name", failure: "The engine is busy." }],
  });
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  fireEvent.click(await list.findByTestId("needs-you-mark-again"));
  expect(await list.findByText("All clear")).toBeTruthy();
  expect(desktop.sendChatMessage).toHaveBeenCalledTimes(1);
  expect(desktop.resolveChatDecision).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: "name", resolvedByMessageId: "reply" }),
  );
});

it("keeps the words when an answer can't be sent", async () => {
  const { desktop } = stubHome([NAME]);
  desktop.sendChatMessage.mockRejectedValueOnce(new Error("The engine stopped."));
  show();
  const list = await openList();
  const field = await list.findByTestId<HTMLTextAreaElement>("needs-you-answer");
  fireEvent.change(field, { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  expect((await list.findByTestId("needs-you-failure")).textContent).toContain(
    "dohc could not send your answer.",
  );
  expect(field.value).toBe("Fair");
});

it("sends an approval to T3 Code, and opens its canvas only when asked", async () => {
  const { desktop } = stubHome([], [{ ...branch, requestId: null }]);
  show();
  const list = await openList();
  fireEvent.click(list.getByTestId("needs-you-tool"));
  await waitFor(() => expect(desktop.openCanvasThread).toHaveBeenCalled());
  expect(went.openWidget).not.toHaveBeenCalled();
  fireEvent.click(list.getByTestId("needs-you-open"));
  expect(went.openWidget).toHaveBeenCalledWith(
    expect.objectContaining({ canvasId: SHOP, linkId: LINK }),
  );
});

it("never says all clear when it could not check the chats", async () => {
  const home = stubHome([], [branch]);
  home.desktop.listOpenQuestions.mockRejectedValue(new Error("The engine stopped."));
  show();
  const list = await openList();
  await list.findByText("Which branch should I use?");
  home.desktop.readCanvasThreadQuestion.mockResolvedValue({ status: "closed" });
  await home.threadsChange([]);
  fireEvent.click(await list.findByRole("button", { name: "Next" }));
  expect(await list.findByTestId("needs-you-sources-failed")).toBeTruthy();
  expect(list.queryByText("All clear")).toBeNull();
});

it("lets go of a question whose file moved out of reach", async () => {
  const { desktop, changed } = stubHome([STOCK]);
  show();
  await count();
  desktop.listOpenQuestions.mockResolvedValue({ truncated: false, questions: [] });
  await changed({ paths: ["notes/prices.md"] });
  await waitFor(() => expect(screen.queryByTestId("needs-you-count")).toBeNull());
});

it("goes to Send answer after a number, so Enter can't change the choice", async () => {
  const { desktop } = stubHome([STOCK]);
  show();
  const list = await openList();
  const first = await list.findByRole("button", { name: /^20/u });
  await waitFor(() => expect(document.activeElement).toBe(first));
  fireEvent.keyDown(first, { key: "2" });
  const send = list.getByTestId("needs-you-poll-send");
  expect(document.activeElement).toBe(send);
  // Changing your mind works from there, and the same number again keeps the choice.
  fireEvent.keyDown(send, { key: "1" });
  fireEvent.keyDown(send, { key: "2" });
  fireEvent.keyDown(send, { key: "2" });
  expect(document.activeElement).toBe(send);
  fireEvent.click(send);
  await waitFor(() =>
    expect(desktop.sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ body: "50" })),
  );
});

it("moves focus to a T3 Code question, then to Next when it's answered there", async () => {
  const labels = { ...branch, id: "wait-2", requestId: "q-2", title: "Print the labels" };
  const home = stubHome([], [branch, labels]);
  show();
  const list = await openList();
  const rebase = await list.findByRole("radio", { name: /Rebase/u });
  await waitFor(() => expect(document.activeElement).toBe(rebase));
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce({ status: "already-answered" });
  await home.threadsChange([labels]);
  const next = await list.findByRole("button", { name: "Next" });
  await waitFor(() => expect(document.activeElement).toBe(next));
  expect(list.queryByTestId("needs-you-skip")).toBeNull();
});

it("leaves focus alone when a question ends while the person works on the canvas", async () => {
  const home = stubHome([STOCK]);
  show();
  const list = await openList();
  const first = await list.findByRole("button", { name: /^20/u });
  await waitFor(() => expect(document.activeElement).toBe(first));
  // jsdom calls a window with no focused element unfocused.
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  act(() => first.blur());
  await home.answeredElsewhere("stock", "20");
  await list.findByTestId("needs-you-next");
  expect(document.activeElement).toBe(document.body);
});

it("shows what you wrote when T3 Code no longer takes the answer", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce(words("What should it be called?"));
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  home.desktop.readCanvasThreadQuestion.mockResolvedValue({ status: "closed" });
  await home.threadsChange([]);
  await list.findByRole("button", { name: "Next" });
  expect(list.getByText("Fair 20")).toBeTruthy();
});

it("shows what the agent said just before a T3 Code question", async () => {
  const { desktop } = stubHome([], [branch]);
  const said = (author: "user" | "agent", text: string) => ({
    id: text,
    author,
    text,
    truncated: false,
  });
  desktop.readCanvasThread.mockResolvedValue({
    messages: [said("user", "Import them"), said("agent", "1,204 subscribers are in.")],
  });
  show();
  const list = await openList();
  expect((await list.findByTestId("needs-you-before")).textContent).toBe(
    "1,204 subscribers are in.",
  );
  expect(list.queryByText("Import them")).toBeNull();
});

it("gets out of the way of the canvas once nothing is left to answer", async () => {
  const home = stubHome([STOCK, NAME]);
  show();
  const list = await openList();
  const onCanvas = () => fireEvent.click(document.body);
  await list.findByText(STOCK.body);
  onCanvas();
  await home.answeredElsewhere("stock", "20");
  await list.findByTestId("needs-you-next");
  onCanvas();
  fireEvent.click(list.getByTestId("needs-you-next"));
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  await home.answeredElsewhere("name");
  await list.findByTestId("needs-you-next");
  // The words they wrote are on show, so it waits.
  onCanvas();
  fireEvent.click(list.getByTestId("needs-you-next"));
  expect(await list.findByText("All clear")).toBeTruthy();
  onCanvas();
  expect(screen.queryByTestId("needs-you")).toBeNull();
});

const words = (question: string): AgentThreadQuestionBox => ({
  status: "open",
  requestId: "q-1",
  questions: [
    // Some tools use a question's own words as its id.
    {
      id: question,
      header: "",
      question,
      options: [],
      multiSelect: false,
      allowCustomAnswer: true,
      required: true,
    },
  ],
});
const closeList = () => fireEvent.click(screen.getByTestId("needs-you-count"));

it("saves the person's words, and never the question", async () => {
  const { desktop } = stubHome([], [branch]);
  desktop.readCanvasThreadQuestion.mockResolvedValue(words("Who gets the layoff letter?"));
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Ask me on Monday" },
  });
  const saved = JSON.stringify(Object.values(localStorage));
  expect(saved).toContain("Ask me on Monday");
  expect(saved).not.toContain("layoff");
});

it("sends an answer once when the list is closed and opened while it's on its way", async () => {
  const { desktop } = stubHome([NAME, STOCK]);
  const sent = deferred<unknown>();
  desktop.sendChatMessage.mockReturnValueOnce(sent.promise);
  show();
  let list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-skip"));
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  closeList();
  list = await openList();
  const send = await list.findByTestId<HTMLButtonElement>("needs-you-send");
  expect(send.disabled).toBe(true);
  closeList();
  await act(async () => sent.reject(new Error("The engine stopped.")));
  list = await openList();
  expect((await list.findByTestId("needs-you-failure")).textContent).toContain(
    "dohc could not send your answer.",
  );
  expect(list.getByTestId<HTMLTextAreaElement>("needs-you-answer").value).toBe("Fair");
  expect(desktop.sendChatMessage).toHaveBeenCalledTimes(1);
});

it("lets go of a T3 Code question it answered after the list closed", async () => {
  const { desktop } = stubHome([], [branch]);
  const sent = deferred<{ status: "answered" }>();
  desktop.answerCanvasThreadQuestion.mockReturnValueOnce(sent.promise);
  show();
  let list = await openList();
  fireEvent.click(await list.findByRole("radio", { name: /Rebase/u }));
  fireEvent.click(list.getByRole("button", { name: "Answer" }));
  await waitFor(() => expect(desktop.answerCanvasThreadQuestion).toHaveBeenCalled());
  expect(list.getByTestId<HTMLButtonElement>("needs-you-skip").disabled).toBe(true);
  closeList();
  list = await openList();
  expect((await list.findByTestId<HTMLButtonElement>("agent-thread-answer-submit")).disabled).toBe(
    true,
  );
  closeList();
  await act(async () => sent.resolve({ status: "answered" }));
  expect(screen.queryByTestId("needs-you-count")).toBeNull();
});

it("goes on from a question T3 Code says is over before the list does", async () => {
  const { desktop } = stubHome(
    [],
    [branch, { ...branch, id: "w-2", requestId: "q-2", sinceMs: 4 }],
  );
  desktop.readCanvasThreadQuestion.mockResolvedValueOnce({ status: "already-answered" });
  show();
  const list = await openList();
  await waitFor(async () => expect((await count()).textContent).toMatch(/1$/u));
  fireEvent.click(await list.findByRole("button", { name: "Next" }));
  expect(await list.findByText("Which branch should I use?")).toBeTruthy();
});

it("keeps an answer begun when a Room takes the thread over from its canvas", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValue(words("What should it be called?"));
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <List tabs />
    </WorkspaceSessionProvider>,
  );
  fireEvent.click(await screen.findByTestId("canvas-needs-you"));
  const list = within(await screen.findByTestId("needs-you"));
  expect(list.getByText("Shop")).toBeTruthy();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  await home.threadsChange([
    {
      ...branch,
      id: "wait-from-the-room",
      source: { from: "room", chatThreadId: "t", agentId: "nova" },
    },
  ]);
  await waitFor(() => expect(home.desktop.readAgentThreadQuestion).toHaveBeenCalled());
  expect(list.queryByText("Shop")).toBeNull();
  expect(list.getByText("Now in a Room")).toBeTruthy();
  expect((await list.findByTestId<HTMLTextAreaElement>("agent-thread-answer-own")).value).toBe(
    "Fair 20",
  );
  // One question, so one answer ends it.
  fireEvent.click(list.getByRole("button", { name: "Answer" }));
  await waitFor(() =>
    expect(home.desktop.answerAgentThreadQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "nova", requestId: "q-1" }),
    ),
  );
  expect(await list.findByText("All clear")).toBeTruthy();
});

it("says so when it couldn't check for questions, even with none to count", async () => {
  const { desktop } = stubHome([]);
  desktop.listOpenQuestions.mockRejectedValue(new Error("The engine stopped."));
  show();
  expect((await count()).getAttribute("aria-label")).toBe(
    "dohc could not check for open questions.",
  );
  const list = await openList();
  expect(await list.findByTestId("needs-you-sources-failed")).toBeTruthy();
});

it("sends a Collection change to its chat, where it can be applied", async () => {
  stubHome([
    {
      ...NAME,
      attachments: [
        {
          id: "f",
          name: "change.json",
          pathHint: "Stock/changes/3f1f6f0e-0d6c-4c52-9a55-0b6f1f6b1a01.json",
        },
      ],
    },
  ]);
  show();
  const list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-change"));
  expect(went.openChat).toHaveBeenCalledWith(expect.objectContaining({ messageId: "name" }));
  expect(list.queryByTestId("needs-you-answer")).toBeNull();
});

it("puts a written answer under the first message of the question's replies", async () => {
  const { desktop } = stubHome([
    { id: "first", body: "Naming", askedAtMs: 1 },
    { ...NAME, parentMessageId: "first" },
  ]);
  desktop.listOpenQuestions.mockResolvedValue({
    truncated: false,
    questions: [
      {
        workspaceId: "home",
        threadId: "t",
        messageId: "name",
        askedAtMs: 2,
        channelId: "room",
        lane: "chat",
      },
    ],
  });
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  await waitFor(() =>
    expect(desktop.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Fair", parentMessageId: "first" }),
    ),
  );
});

it("keeps a saved reply's receipt still when dohc couldn't read which reply settled the question", async () => {
  const { desktop } = stubHome([NAME]);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    failure: "Could not show the saved reply.",
  });
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  const pop = vi.spyOn(motion, "popMark");
  fireEvent.click(list.getByTestId("needs-you-send"));
  expect((await list.findByTestId("needs-you-sent")).textContent).toBe("Sent to Nova: Fair");
  expect(pop).not.toHaveBeenCalled();
  expect(desktop.sendChatMessage).toHaveBeenCalledTimes(1);
});

it("still says the answer was sent after dohc restarts, and only marks it", async () => {
  const { desktop } = stubHome([NAME]);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    resolveFailures: [{ messageId: "name", failure: "The engine is busy." }],
  });
  const first = show();
  let list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  await list.findByTestId("needs-you-mark-again");
  first.unmount();
  stores = new Map();
  show();
  list = await openList();
  const again = await list.findByTestId("needs-you-mark-again");
  expect(list.getByTestId("needs-you-failure").textContent).toContain("Sent your answer.");
  await waitFor(() => expect(document.activeElement).toBe(again));
  fireEvent.click(again);
  expect(await list.findByText("All clear")).toBeTruthy();
  expect(desktop.sendChatMessage).toHaveBeenCalledTimes(1);
});

it("leaves focus on the canvas when an answer to T3 Code fails", async () => {
  const { desktop } = stubHome([], [branch]);
  const sent = deferred<{ status: "answered" }>();
  desktop.answerCanvasThreadQuestion.mockReturnValueOnce(sent.promise);
  const elsewhere = document.body.appendChild(document.createElement("input"));
  show();
  const list = await openList();
  fireEvent.click(await list.findByRole("radio", { name: /Rebase/u }));
  fireEvent.click(list.getByRole("button", { name: "Answer" }));
  await waitFor(() => expect(desktop.answerCanvasThreadQuestion).toHaveBeenCalled());
  elsewhere.focus();
  await act(async () => sent.reject(new Error("T3 Code stopped.")));
  await list.findByTestId("agent-thread-answer-failure");
  expect(document.activeElement).toBe(elsewhere);
  elsewhere.remove();
});

it("keeps words written for other questions when the bar it sits in changes", async () => {
  const { desktop } = stubHome([NAME]);
  const at = (place: string) => (
    <WorkspaceSessionProvider workspaceId="home">
      <List place={place} />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(at("top"));
  const list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  closeList();
  // Answered elsewhere, with their words unsent.
  desktop.listOpenQuestions.mockResolvedValue({ truncated: false, questions: [] });
  rerender(at("footer"));
  await waitFor(() => expect(desktop.listOpenQuestions).toHaveBeenCalledTimes(2));
  await act(async () => undefined);
  expect(JSON.stringify(Object.values(localStorage))).toContain("Fair");
});

it("keeps words written before T3 Code was heard in full", async () => {
  const home = stubHome([], [branch], false);
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce(words("What should it be called?"));
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  home.desktop.readCanvasThreadQuestion.mockResolvedValue({ status: "closed" });
  await home.threadsChange([]);
  await list.findByRole("button", { name: "Next" });
  expect(list.getByText("Fair 20")).toBeTruthy();
});

it("shows unsent words, not Skip, when the thread was unlinked", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce(words("What should it be called?"));
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  home.desktop.readCanvasThreadQuestion.mockRejectedValue(new Error("No such thread."));
  await home.threadsChange([]);
  await list.findByTestId("needs-you-next");
  expect(list.getByText("Fair 20")).toBeTruthy();
  expect(list.queryByTestId("needs-you-skip")).toBeNull();
});

it("keeps an answer on its way, and unsent words, when the home reloads", async () => {
  const { desktop, answeredElsewhere } = stubHome([NAME, { ...NAME, id: "price", askedAtMs: 3 }]);
  const sent = deferred<unknown>();
  desktop.sendChatMessage.mockReturnValueOnce(sent.promise);
  const first = show();
  let list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  await waitFor(() => expect(desktop.sendChatMessage).toHaveBeenCalled());
  first.unmount();
  const second = show();
  list = await openList();
  expect((await list.findByTestId<HTMLButtonElement>("needs-you-send")).disabled).toBe(true);
  await act(async () => sent.reject(new Error("The engine stopped.")));
  await answeredElsewhere("name");
  await list.findByTestId("needs-you-next");
  second.unmount();
  show();
  list = await openList();
  expect(await list.findByText("Fair")).toBeTruthy();
  expect(list.getByTestId("needs-you-next")).toBeTruthy();
});

it("asks a T3 Code question again when it waits again, and Next always moves on", async () => {
  const home = stubHome([], [branch]);
  show();
  const list = await openList();
  await list.findByText("Which branch should I use?");
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce({ status: "closed" });
  await home.threadsChange([]);
  await list.findByRole("button", { name: "Next" });
  await home.threadsChange([branch]);
  expect(await list.findByText("Which branch should I use?")).toBeTruthy();
  home.desktop.readCanvasThreadQuestion.mockResolvedValue({ status: "closed" });
  await home.threadsChange([]);
  await list.findByRole("button", { name: "Next" });
  await home.threadsChange([branch]);
  await act(async () => undefined);
  fireEvent.click(await list.findByRole("button", { name: "Next" }));
  expect(await list.findByText("Checking T3 Code…")).toBeTruthy();
});

it("doesn't say a question was answered when its chat moved out of reach", async () => {
  const { desktop, changed } = stubHome([STOCK]);
  show();
  const list = await openList();
  await list.findByText(STOCK.body);
  desktop.listOpenQuestions.mockResolvedValue({ truncated: false, questions: [] });
  await changed({ paths: ["notes/prices.md"] });
  expect(await list.findByText("This question no longer needs an answer.")).toBeTruthy();
});

it("says what went where until the person moves on, and takes no second click for the next question", async () => {
  const { desktop } = stubHome([STOCK, NAME], [branch]);
  show();
  const list = await openList();
  fireEvent.click(await list.findByText("50"), { detail: 1 });
  fireEvent.click(list.getByTestId("needs-you-poll-send"), { detail: 1 });
  await list.findByText(NAME.body);
  expect(list.getByTestId("needs-you-sent").textContent).toBe("Sent to Nova: 50");
  // The same double-click, now over the next question.
  fireEvent.click(list.getByTestId("needs-you-skip"), { detail: 2 });
  expect(list.getByText(NAME.body)).toBeTruthy();
  fireEvent.click(list.getByTestId("needs-you-skip"), { detail: 1 });
  expect(list.queryByTestId("needs-you-sent")).toBeNull();
  fireEvent.click(await list.findByRole("radio", { name: /Rebase/u }));
  fireEvent.click(list.getByRole("button", { name: "Answer" }));
  await waitFor(() => expect(desktop.answerCanvasThreadQuestion).toHaveBeenCalled());
  // An option by its label, never its value.
  expect((await list.findByTestId("needs-you-sent")).textContent).toBe(
    "Sent to Fix the checkout: Rebase",
  );
});

it("keeps an answer begun when dohc restarts while an approval hides its question", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValue(words("What should it be called?"));
  const first = show();
  let list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  first.unmount();
  stores = new Map();
  await home.threadsChange([{ ...branch, id: "approval", requestId: null }]);
  show();
  await count();
  await home.threadsChange([branch]);
  list = await openList();
  expect((await list.findByTestId<HTMLTextAreaElement>("agent-thread-answer-own")).value).toBe(
    "Fair 20",
  );
});

it("offers Next only once it has read again that a question that came back is over", async () => {
  const home = stubHome([], [branch]);
  show();
  const list = await openList();
  await list.findByText("Which branch should I use?");
  const late = deferred<AgentThreadQuestionBox>();
  home.desktop.readCanvasThreadQuestion.mockReturnValueOnce(late.promise);
  await home.threadsChange([]);
  // It comes back before the read that found it closed.
  const again = deferred<AgentThreadQuestionBox>();
  home.desktop.readCanvasThreadQuestion.mockReturnValueOnce(again.promise);
  await home.threadsChange([branch]);
  await act(async () => late.resolve({ status: "closed" }));
  expect(list.queryByRole("button", { name: "Next" })).toBeNull();
  await act(async () => again.reject(new Error("T3 Code stopped.")));
  expect(list.queryByRole("button", { name: "Next" })).toBeNull();
  fireEvent.click(await list.findByTestId("agent-thread-answer-retry"));
  expect(await list.findByText("Which branch should I use?")).toBeTruthy();
});

it("never calls a reply that was sent unsent, even when its chat is out of reach", async () => {
  const { desktop, changed } = stubHome([NAME]);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    resolveFailures: [{ messageId: "name", failure: "The engine is busy." }],
  });
  const first = show();
  let list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  fireEvent.click(list.getByTestId("needs-you-send"));
  await list.findByTestId("needs-you-mark-again");
  first.unmount();
  desktop.listChatMessages.mockRejectedValue(new Error("No such chat."));
  show();
  list = await openList();
  await list.findByTestId("needs-you-unread");
  desktop.listOpenQuestions.mockResolvedValue({ truncated: false, questions: [] });
  await changed({ chatChanged: true });
  await list.findByTestId("needs-you-next");
  expect(list.queryByText("Fair")).toBeNull();
});

it("counts a chat question as read once the list shows it", async () => {
  stubHome([STOCK]);
  show();
  await count();
  expect(messageOnScreen("stock")).toBe(false);
  const list = await openList();
  await list.findByText(STOCK.body);
  expect(messageOnScreen("stock")).toBe(true);
  closeList();
  expect(messageOnScreen("stock")).toBe(false);
});

it("tells Notices when the list goes behind the canvas list and comes back", async () => {
  stubHome([STOCK]);
  const list = (behind: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <List behind={behind} />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(list(false));
  const panel = await openList();
  await panel.findByText(STOCK.body);
  const seen: boolean[] = [];
  const stop = watchChatsOnScreen(() => seen.push(messageOnScreen("stock")));
  try {
    rerender(list(true));
    await waitFor(() => expect(seen.at(-1)).toBe(false));
    rerender(list(false));
    await waitFor(() => expect(seen.at(-1)).toBe(true));
  } finally {
    stop();
  }
});

it("shows a question again when it only read as closed and T3 Code still names it", async () => {
  const { desktop } = stubHome([], [branch]);
  desktop.readCanvasThreadQuestion.mockResolvedValueOnce({ status: "closed" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  try {
    show();
    const list = await openList();
    fireEvent.click(await list.findByRole("button", { name: "Next" }));
    // An approval would read the same, so nothing is clear yet.
    await list.findByText("Checking T3 Code…");
    expect(list.queryByText("All clear")).toBeNull();
    await act(async () => vi.advanceTimersByTime(RECHECK_MS + 200));
    expect((await count()).textContent).toMatch(/1$/u);
    expect(await list.findByText("Which branch should I use?")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("is all clear once T3 Code no longer names a question that read as closed", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce({ status: "closed" });
  show();
  const list = await openList();
  fireEvent.click(await list.findByRole("button", { name: "Next" }));
  await list.findByText("Checking T3 Code…");
  await home.threadsChange([]);
  await list.findByText("All clear");
});

it("shows words saved in another window that had this home since", async () => {
  stubHome([NAME]);
  const first = show();
  let list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair" } });
  first.unmount();
  const here = stores;
  stores = new Map();
  const second = show();
  list = await openList();
  fireEvent.change(await list.findByTestId("needs-you-answer"), { target: { value: "Fair 20" } });
  second.unmount();
  stores = here;
  show();
  list = await openList();
  expect((await list.findByTestId<HTMLTextAreaElement>("needs-you-answer")).value).toBe("Fair 20");
});

it("doesn't say an answer wasn't sent when nobody can tell", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce(words("What should it be called?"));
  const sent = deferred<{ status: "answered" }>();
  home.desktop.answerCanvasThreadQuestion.mockReturnValueOnce(sent.promise);
  const first = show();
  let list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  fireEvent.click(list.getByRole("button", { name: "Answer" }));
  await waitFor(() => expect(home.desktop.answerCanvasThreadQuestion).toHaveBeenCalled());
  first.unmount();
  // The window went to another home, so main can't say what became of it.
  await act(async () => sent.reject(new Error("The window moved on.")));
  home.desktop.readCanvasThreadQuestion.mockResolvedValue({ status: "already-answered" });
  show();
  list = await openList();
  expect(await list.findByText("Your answer may not have been sent:")).toBeTruthy();
  expect(list.getByText("Fair 20")).toBeTruthy();
});

it("keeps an answer begun when Next is pressed on a question an approval only hid", async () => {
  const home = stubHome([], [branch]);
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce(words("What should it be called?"));
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  home.desktop.readCanvasThreadQuestion.mockResolvedValueOnce({ status: "closed" });
  const approval = { ...branch, id: "approval", requestId: null };
  await home.threadsChange([approval]);
  fireEvent.click(await list.findByRole("button", { name: "Next" }));
  await list.findByTestId("needs-you-tool");
  home.desktop.readCanvasThreadQuestion.mockResolvedValue(words("What should it be called?"));
  await home.threadsChange([approval]);
  await home.threadsChange([branch]);
  fireEvent.click(await list.findByTestId("needs-you-next"));
  expect((await list.findByTestId<HTMLTextAreaElement>("agent-thread-answer-own")).value).toBe(
    "Fair 20",
  );
  // Once T3 Code surely no longer waits on it, the words go.
  home.desktop.readCanvasThreadQuestion.mockResolvedValue({ status: "closed" });
  await home.threadsChange([]);
  fireEvent.click(await list.findByRole("button", { name: "Next" }));
  await home.threadsChange([]);
  expect(JSON.stringify(Object.values(localStorage))).not.toContain("Fair 20");
});

it("names a written poll answer it had to mark again", async () => {
  const { desktop } = stubHome([STOCK]);
  desktop.sendChatMessage.mockResolvedValueOnce({
    message: { id: "reply", threadId: "t" },
    resolveFailures: [{ messageId: "stock", failure: "The engine is busy." }],
  });
  show();
  const list = await openList();
  fireEvent.click(await list.findByTestId("needs-you-poll-other"));
  fireEvent.change(await list.findByTestId("needs-you-poll-other-input"), {
    target: { value: "Thirty" },
  });
  fireEvent.click(list.getByTestId("needs-you-poll-send"));
  fireEvent.click(await list.findByTestId("needs-you-mark-again"));
  expect((await list.findByTestId("needs-you-sent")).textContent).toBe("Sent to Nova: Thirty");
});

it("still can't tell whether an answer was sent when its second try finds the question over", async () => {
  const { desktop } = stubHome([], [branch]);
  desktop.readCanvasThreadQuestion.mockResolvedValue(words("What should it be called?"));
  desktop.answerCanvasThreadQuestion
    .mockRejectedValueOnce(new Error("T3 Code took too long."))
    .mockResolvedValueOnce({ status: "already-answered" } as never);
  show();
  const list = await openList();
  fireEvent.change(await list.findByTestId("agent-thread-answer-own"), {
    target: { value: "Fair 20" },
  });
  fireEvent.click(list.getByRole("button", { name: "Answer" }), { detail: 1 });
  await list.findByTestId("agent-thread-answer-failure");
  fireEvent.click(list.getByRole("button", { name: "Answer" }), { detail: 1 });
  expect(await list.findByText("Your answer may not have been sent:")).toBeTruthy();
  // The same double-click, now over Next.
  fireEvent.click(list.getByRole("button", { name: "Next" }), { detail: 2 });
  expect(list.getByText("Fair 20")).toBeTruthy();
  fireEvent.click(list.getByRole("button", { name: "Next" }), { detail: 1 });
  expect(await list.findByText("All clear")).toBeTruthy();
});

it("keeps toasts above the list only while they would cover it", async () => {
  stubHome([STOCK]);
  const box = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue({ right: 600, top: 300, height: 200 } as DOMRect);
  const room = () => document.documentElement.style.getPropertyValue("--dohc-composer-room");
  const resize = (width: number) => {
    vi.stubGlobal("innerWidth", width);
    act(() => void window.dispatchEvent(new Event("resize")));
  };
  try {
    vi.stubGlobal("innerWidth", 1030);
    render(
      <WorkspaceSessionProvider workspaceId="home">
        <div className="cv-footer">
          <List />
        </div>
      </WorkspaceSessionProvider>,
    );
    await openList();
    expect(room()).not.toBe("");
    resize(1200);
    expect(room()).toBe("");
    resize(1030);
    expect(room()).toBe(`${window.innerHeight - 300}px`);
    // A toast stays on screen above a list that reaches the top.
    vi.stubGlobal("innerHeight", 320);
    box.mockReturnValue({ right: 600, top: 10, height: 200 } as DOMRect);
    resize(1030);
    expect(room()).toBe("180px");
    // So do several of them.
    act(() => fitToasts(200));
    expect(room()).toBe("96px");
    act(() => fitToasts(0));
    // A dialog covers the list, and would only lose its own room to raised toasts.
    const dialog = render(<Overlay onClose={() => undefined}>Settings</Overlay>);
    expect(room()).toBe("");
    dialog.unmount();
    expect(room()).toBe("180px");
    // The page icon picker is a dialog of its own.
    const icons = render(
      <IconPicker icon={undefined} onChoose={vi.fn()} onRemove={vi.fn()} onClose={vi.fn()} />,
    );
    expect(room()).toBe("");
    icons.unmount();
    expect(room()).toBe("180px");
    closeList();
    expect(room()).toBe("");
  } finally {
    box.mockRestore();
  }
});

it("only says T3 Code hasn’t answered when it takes a while", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  try {
    const home = stubHome([], [branch]);
    show();
    const list = await openList();
    await list.findByText("Which branch should I use?");
    // Each answer has dohc ask T3 Code what still waits, which takes a moment.
    fireEvent.click(list.getByRole("radio", { name: /Rebase/u }));
    fireEvent.click(list.getByRole("button", { name: "Answer" }));
    await home.threadsChange([], false);
    await list.findByText("Checking T3 Code…");
    expect(list.queryByText(/hasn’t heard from T3 Code/u)).toBeNull();
    await act(async () => vi.advanceTimersByTime(UNHEARD_MS + 200));
    expect(await list.findByText(/hasn’t heard from T3 Code/u)).toBeTruthy();
    await home.threadsChange([]);
    expect(await list.findByText("All clear")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
