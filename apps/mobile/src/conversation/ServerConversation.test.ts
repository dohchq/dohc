// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { copyText } from "../copy";
import { createServerClient } from "../server/client";
import { chatMessage } from "../server/testMessages";
import { testServer } from "../server/testServer";
import { views } from "../server/workspaceData";
import { ThreadOrMissing, type ChatThread } from "../server/workspaceReads";
import { threadRoute } from "../workspace/threadRoute";
import { createDraftStore } from "./drafts";
import { ServerConversation } from "./ServerConversation";
import type { ConversationItem } from "./serverMessages";
import { ops, READY } from "./testOutbox";

const view = views.thread("t1");
let thread: ChatThread;
let fontScale = 1;
const stores = {
  data: { workspaceId: "home", instance: 1, markRead: vi.fn() },
  drafts: createDraftStore(),
  outbox: { state: () => READY, subscribe: () => () => {} },
};
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => stores,
  useSignIn: () => ({ userId: "owner" }),
  useAccount: () => ({ workspaces: { status: "loading" } }),
}));
vi.mock("../workspace/useView", () => ({
  useView: ({ id }: { id: string }) => ({
    state: { value: id === view.id ? thread : null, loading: false, problem: null },
  }),
  useKeptContentProblem: () => null,
  useProblemText: () => vi.fn(),
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => threadRoute("home", "t1", { message: "child" }).params,
  useRouter: () => ({}),
}));
// Render only the anchored row. The other messages must not supply words to the assertions below.
vi.mock("@legendapp/list/keyboard", () => ({
  KeyboardAwareLegendList: ({
    data,
    initialScrollIndex,
    renderItem,
  }: {
    data: ConversationItem[];
    initialScrollIndex: number;
    renderItem(props: { item: ConversationItem }): ReactNode;
  }) => h("article", null, renderItem({ item: data[initialScrollIndex]! })),
}));
vi.mock("react-native", () => {
  const Pass = ({ children }: { children: ReactNode }) => children;
  return {
    View: Pass,
    Pressable: Pass,
    Text: ({
      children,
      numberOfLines,
      accessibilityLabel,
    }: {
      children: ReactNode;
      numberOfLines?: number;
      accessibilityLabel?: string;
    }) => h("span", { "data-lines": numberOfLines, "aria-label": accessibilityLabel }, children),
    Platform: { OS: "ios", select: ({ ios }: { ios: string }) => ios },
    StyleSheet: { create: (styles: unknown) => styles },
    useWindowDimensions: () => ({ fontScale }),
  };
});
vi.mock("../RipplePressable", () => ({
  RipplePressable: ({
    accessibilityLabel,
    onPress,
  }: {
    accessibilityLabel: string;
    onPress(): void;
  }) => h("button", { "aria-label": accessibilityLabel, onClick: onPress }),
}));
vi.mock("./Composer", () => ({
  Composer: ({ replyTo }: { replyTo?: { excerpt: string } }) =>
    h("input", { placeholder: replyTo?.excerpt }),
  outboxProblem: () => null,
  dockOffset: () => ({ opened: 0 }),
}));
vi.mock("react-native-keyboard-controller", () => ({}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => true }));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../icons", () => ({
  Reply: () => null,
  Copy: () => null,
  SmilePlus: () => null,
  Ban: () => null,
}));
vi.mock("../haptics", () => ({}));
vi.mock("../sampleBuild", () => ({ sampleBuild: false }));
vi.mock("../copy", () => ({ copyText: vi.fn(), useCopiedMark: () => [false, vi.fn()] }));
vi.mock("../backCloses", () => ({ useBackCloses: vi.fn() }));
vi.mock("../agents/useAgentStates", () => ({ useWatchAgents: vi.fn() }));
vi.mock("../account/useAccountName", () => ({ useAccountName: () => "Maya" }));
vi.mock("../workspace/ListStates", () => ({ useWorkspaceGap: () => null, HoldRow: () => null }));
vi.mock("../account/ProblemLine", () => ({}));
vi.mock("../chats/AgentCardSheet", () => ({}));
vi.mock("../AgentMark", () => ({}));
vi.mock("../Landed", () => ({}));
vi.mock("../openWebLink", () => ({}));
vi.mock("../SpringPressable", () => ({ WIDE_GIVE: 0 }));
vi.mock("../symbolFallback", () => ({ symbolFallback: () => null }));
vi.mock("./useVisible", () => ({ useVisible: () => true }));
vi.mock("./useChatFiles", () => ({ useChatFiles: () => null }));
vi.mock("./useChatWakes", () => ({ useChatWakes: () => ({ view: null }) }));
vi.mock("./MessageFiles", () => ({
  PicturesProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./WorkLinks", () => ({
  WorkLinksProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./SwipeToReply", () => ({
  SwipeToReply: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./DecisionCard", () => ({}));
vi.mock("./ReactionDetailSheet", () => ({}));
vi.mock("./Rise", () => ({}));
vi.mock("./WakeState", () => ({}));

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const screen = document.body.appendChild(document.createElement("div"));
  const root = createRoot(screen);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    screen.remove();
    fontScale = 1;
    vi.unstubAllGlobals();
  });
  async function show(next: ChatThread) {
    thread = next;
    await act(async () => root.render(h(ServerConversation)));
    return screen.querySelector("article")!;
  }
  return { screen, show };
}

async function reopened(parentMessageId: string) {
  const server = testServer();
  const message = (id: string, body: string, createdAtMs: number) => ({
    id,
    body,
    createdAtMs,
    threadId: "t1",
    authorKind: "human",
    authorDisplayName: "Maya",
    needsDecision: false,
    attachments: [],
  });
  const poll = (id: string, body: string, resolvedByMessageId: string) => ({
    ...message(id, body, 1),
    needsDecision: true,
    decisionState: "resolved",
    options: ["A", "B"],
    chosenOption: "B",
    resolvedByMessageId,
  });
  server.on(
    "POST",
    "/sync/home/ops/chat",
    ops({
      ok: true,
      thread: { id: "t1", title: "Trip" },
      messages: [
        poll("q1", "Cover?", "b1"),
        poll("q2", "Map?", "b2"),
        message("b1", "B", 2),
        message("b2", "B", 3),
        { ...message("child", "Actually A", 4), parentMessageId },
        message("later", "Later", 5),
      ],
    }),
  );
  const signal = new AbortController().signal;
  const client = createServerClient({
    origin: server.origin,
    fetch: server.fetch,
    token: "test",
    signal,
  });
  const { value } = await view.read(client, "home", signal);
  const restored = ThreadOrMissing.parse(JSON.parse(JSON.stringify(value)));
  if (restored.kind !== "thread") throw new Error("Expected a thread");
  return restored;
}

it("shows which B a reply targets after reopening and keeps the row's controls on the reply", async () => {
  const { screen, show } = mount();
  const words = (row: HTMLElement) =>
    [...row.querySelectorAll("span")].map((text) => text.textContent);
  const first = words(await show(await reopened("b1")));
  const map = await show(await reopened("b2"));
  expect([first, words(map)]).toEqual([
    ["Cover? · Reply to “B” · Maya", "Actually A"],
    ["Map? · Reply to “B” · Maya", "Actually A"],
  ]);
  const line = map.querySelector('[data-lines="2"]')!;
  expect(line.getAttribute("aria-label")).toBe(line.textContent);
  expect(stores.data.markRead).toHaveBeenLastCalledWith("t1", "child", false, [
    "q1",
    "q2",
    "b1",
    "b2",
    "child",
  ]);
  const buttons = [...map.querySelectorAll("button")];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Add reaction",
    "Reply",
    "Copy text",
  ]);
  await act(async () => buttons[2]!.click());
  expect(copyText).toHaveBeenCalledExactlyOnceWith("Actually A");
  await act(async () => buttons[1]!.click());
  expect(screen.querySelector("input")?.placeholder).toBe("Actually A");
});

it("distinguishes two B answers by time and refreshes just the question with larger text", async () => {
  const { show } = mount();
  const original = await reopened("b1");
  const [first, second, answer, other, child] = original.messages;
  const morning = { ...first!, body: "Meet at 8:00?" };
  const later = { ...second!, body: "Meet at 9:00?" };
  const read = { ...original, messages: [morning, later, answer!, other!, child!] };
  const row = await show(read);
  const label = () => row.querySelector("span[aria-label]")!;
  const eight = label().textContent;
  await show({
    ...read,
    messages: [morning, later, answer!, other!, { ...child!, parentMessageId: "b2" }],
  });
  expect([eight, label().textContent]).toEqual([
    "Meet at 8:00? · Reply to “B” · Maya",
    "Meet at 9:00? · Reply to “B” · Maya",
  ]);
  const before = thread;
  const next = view.carry!(before, {
    ...before,
    messages: before.messages.map((message) =>
      message.id === "q2" ? { ...message, body: "Meet at 19:52?" } : { ...message },
    ),
  });
  if (next.kind !== "thread") throw new Error("Expected a thread");
  expect(next.messages[3]).toBe(before.messages[3]);
  expect(next.messages[4]).toBe(before.messages[4]);
  fontScale = 2;
  await show(next);
  expect(label().textContent).toBe("Meet at 19:52? · Reply to “B” · Maya");
  expect(label().getAttribute("aria-label")).toBe(label().textContent);
  expect(label().hasAttribute("data-lines")).toBe(false);
});

it("quotes a shared desktop root without assigning the comment to its earlier poll", async () => {
  const { show } = mount();
  const original = await reopened("b1");
  const [cover, map, first, second, child] = original.messages;
  const root = first!.id;
  const label = async (...messages: ChatThread["messages"]) =>
    (await show({ ...original, messages })).querySelector("span[aria-label]")?.textContent;
  const question = { ...map!, parentMessageId: root, createdAtMs: 3 };
  const answer = { ...second!, parentMessageId: root };
  // A poll choice sits beside its question. The desktop thread composer also sends under the root.
  expect(await label(cover!, first!, child!)).toBe("Cover? · Reply to “B” · Maya");
  expect(await label(cover!, first!, question, answer, child!)).toBe("Reply to “B” · Maya");
  // Deleting the poll clears its body and decision fields but leaves its parent and both answers.
  const deleted = chatMessage({
    id: question.id,
    parentMessageId: root,
    createdAtMs: question.createdAtMs,
    deletedAtMs: 5,
  });
  expect(await label(cover!, first!, deleted, answer, child!)).toBe("Reply to “B” · Maya");
  expect(await label(cover!, first!, { ...deleted, threadId: "other" }, answer, child!)).toBe(
    "Cover? · Reply to “B” · Maya",
  );
  expect(
    await label(cover!, first!, question, answer, { ...child!, parentMessageId: answer.id }),
  ).toBe("Map? · Reply to “B” · Maya");
  // A question further down a reply chain opens under the same desktop root.
  const followUp = chatMessage({ id: "follow-up", parentMessageId: root, body: "One more thing" });
  expect(
    await label(cover!, first!, followUp, { ...question, parentMessageId: followUp.id }, child!),
  ).toBe("Reply to “B” · Maya");
});

it("keeps a poll qualifier for siblings and leaf answers but not an intermediate answer", async () => {
  const { show } = mount();
  const original = await reopened("b1");
  const [cover, map, first, second, child] = original.messages;
  const root = chatMessage({ id: "r0", body: "Trip", createdAtMs: 0 });
  const label = async (pollParent: string, replyParent: string) => {
    const row = await show({
      ...original,
      messages: [
        root,
        { ...cover!, parentMessageId: root.id },
        { ...first!, parentMessageId: root.id },
        { ...map!, parentMessageId: pollParent, createdAtMs: 3 },
        { ...second!, parentMessageId: pollParent },
        { ...child!, parentMessageId: replyParent },
      ],
    });
    return row.querySelector("span[aria-label]")?.textContent;
  };
  expect(await label(root.id, "b1")).toBe("Cover? · Reply to “B” · Maya");
  expect(await label("b1", "b2")).toBe("Map? · Reply to “B” · Maya");
  expect(await label("b1", "b1")).toBe("Reply to “B” · Maya");
});

it("quotes only the direct parent unless a single visible question names that answer", async () => {
  const { show } = mount();
  const original = await reopened("b1");
  const [cover, map, answer, , child] = original.messages;
  const row = await show({ ...original, messages: [cover!, { ...child!, parentMessageId: "q1" }] });
  expect(row.textContent).toContain("Reply to “Cover?”");
  await show(original);
  expect(row.textContent).toContain("Cover?");
  for (const questions of [
    [map!],
    [{ ...cover!, deletedAtMs: 5 }],
    [cover!, { ...map!, resolvedByMessageId: "b1" }],
  ]) {
    await show({ ...original, messages: [...questions, answer!, child!] });
    expect(row.querySelector('[data-lines="2"]')?.textContent).toBe("Reply to “B” · Maya");
  }
});

it("refreshes the target even when the store reuses the child and drops unavailable text", async () => {
  const { show, screen } = mount();
  const parent = chatMessage({ id: "parent", body: "Original" });
  const child = chatMessage({
    id: "child",
    parentMessageId: parent.id,
    body: "Actually A",
    createdAtMs: 2,
  });
  const initial: ChatThread = { kind: "thread", id: "t1", title: "", messages: [parent, child] };
  const row = await show(initial);
  expect(row.textContent).toContain("Original");
  const field = screen.querySelector("input")!;
  field.focus();
  const refresh = async (...parents: ChatThread["messages"]) => {
    const next = view.carry!(thread, { ...initial, messages: [...parents, { ...child }] });
    if (next.kind !== "thread") throw new Error("Expected a thread");
    expect(next.messages.at(-1)).toBe(child);
    await show(next);
    expect(document.activeElement).toBe(field);
  };
  await refresh({ ...parent, body: "New\nwording" });
  expect(row.textContent).toContain("New wording");
  await refresh({
    ...parent,
    authorName: "someone@example.com",
    body: "Plan @[work:" + "a".repeat(43) + "]",
  });
  expect(row.textContent).toContain("Plan");
  expect(row.outerHTML).not.toMatch(/example.com|work:|aaaaa/);
  await refresh({ ...parent, body: "https://example.com/hidden" });
  expect(row.textContent).toContain("Reply to Maya Chen");
  expect(row.outerHTML).not.toMatch(/example.com|hidden|Unavailable/);
  for (const entries of [
    [],
    [{ ...parent, deletedAtMs: 3 }],
    [{ ...parent, threadId: "elsewhere" }],
    [parent, { ...parent, body: "Ambiguous" }],
  ]) {
    await refresh(...entries);
    expect(row.textContent).toContain("Unavailable");
    expect(row.outerHTML).not.toMatch(/Original|New wording|parent|hidden|Ambiguous/);
  }
  await show({ ...initial, messages: [{ ...child, parentMessageId: null }] });
  expect(row.textContent).not.toContain("Reply");
  await show({ ...initial, messages: [parent, { ...child, deletedAtMs: 3 }] });
  expect(row.textContent).toContain("Message deleted");
  expect(row.textContent).not.toContain("Original");
});
