// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ViewState } from "../server/workspaceData";
import type { FileChatsRead } from "../server/workspaceReads";
import { FileCommentsSheet } from "./FileCommentsSheet";

type State = ViewState<FileChatsRead>;
const world = vi.hoisted(() => ({
  state: null as unknown,
  visible: true,
  listeners: new Set<() => void>(),
  asked: [] as string[],
}));

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const box = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Platform: { OS: "ios" },
    Pressable: (props: { children?: ReactNode; accessibilityLabel?: string }) =>
      createElement("button", { "aria-label": props.accessibilityLabel }, props.children),
    ScrollView: box,
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    Text: box,
    View: box,
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("../icons", () => ({ ChevronRight: () => null, MessageSquare: () => null }));
vi.mock("../account/AccountProvider", () => {
  const data = {
    workspaceId: "home",
    instance: 1,
    subscribe: (_view: unknown, listener: () => void) => {
      world.listeners.add(listener);
      return () => world.listeners.delete(listener);
    },
    state: () => world.state,
    invalidate: () => world.asked.push("invalidate"),
    retry: () => world.asked.push("retry"),
  };
  const stores = { data, outbox: { wake: () => {} } };
  const signIn = { origin: "https://server.test", userId: "ana", isCurrent: () => true };
  return { useAccountStores: () => stores, useSignIn: () => signIn };
});
vi.mock("../account/ProblemLine", () => ({ ProblemLine: () => null }));
vi.mock("../account/useAccountName", () => ({ useAccountName: () => "Ana" }));
vi.mock("../chats/Workspaces", () => ({ useShownWorkspaces: () => ({ current: null }) }));
vi.mock("../conversation/Composer", () => ({ Composer: () => null, outboxProblem: () => null }));
vi.mock("../conversation/MessageRow", () => ({ MessageRow: () => null }));
vi.mock("../conversation/useOutbox", () => ({
  useConversationWrites: () => ({}),
  useLocalActions: () => ({}),
  useOutboxState: () => null,
}));
vi.mock("../conversation/useVisible", () => ({ useVisible: () => world.visible }));
vi.mock("../home/FileNameSheet", () => ({
  SheetModal: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../notices/ActionPill", () => ({ ActionPill: () => null }));
vi.mock("../notices/NoticesState", () => ({ useNoticesActions: () => ({}) }));
vi.mock("../notices/Toast", () => ({ useHideToast: () => {}, useShowToast: () => {} }));
vi.mock("../theme", () => ({ useTheme: () => ({}), workspaceMarkFills: [] }));
vi.mock("../touch", () => ({ pressFill: () => null, ripple: () => null, TOUCH: 44 }));
vi.mock("../workspace/ListStates", () => ({ EmptyLine: () => null, HoldRow: () => null }));
vi.mock("../workspace/serverUnreachable", () => ({
  useCover: () => null,
  useFeedState: () => null,
}));

const answered: State = {
  value: {
    fileObjectId: "object",
    threads: [
      { id: "mine", title: "Mine", updatedAtMs: 2, ownerOnly: true },
      { id: "ours", title: "Ours", updatedAtMs: 1 },
    ],
  },
  loading: false,
  problem: null,
  failures: 0,
};
let root: ReturnType<typeof createRoot>;
const sheet = (open = true) =>
  h(FileCommentsSheet, { open, path: "a.md", objectId: "object", onClose: () => {} });
const show = (state: State) =>
  act(async () => {
    world.state = state;
    for (const listener of world.listeners) listener();
  });
const rows = () => [...document.querySelectorAll("button")].map((row) => row.ariaLabel);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(world, { state: answered, visible: true, asked: [] });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(sheet()));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("says on the row, and to a screen reader, that only the owner reads a comment", () => {
  expect(rows()).toEqual(["Mine · Only you", "Ours"]);
  expect(document.body.textContent?.match(/Only you/g)).toHaveLength(1);
});

it("says nothing by an answer that something put in doubt, that was saved, or before one that failed", async () => {
  for (const doubt of [{ stale: true }, { fromCache: true }, { problem: "offline" as never }]) {
    await show({ ...answered, ...doubt });
    expect(rows(), JSON.stringify(doubt)).toEqual(["Mine", "Ours"]);
    await show(answered);
    expect(rows()).toEqual(["Mine · Only you", "Ours"]);
  }
});

it("asks when it opens, every 30 seconds, and when the app comes back, but not while closed", async () => {
  expect(world.asked).toEqual(["invalidate"]);
  await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
  // A regular read puts nothing in doubt by itself.
  expect(world.asked).toEqual(["invalidate", "retry"]);
  world.visible = false;
  await act(async () => root.render(sheet()));
  await act(async () => void (await vi.advanceTimersByTimeAsync(90_000)));
  expect(world.asked).toHaveLength(2);
  world.visible = true;
  await act(async () => root.render(sheet()));
  expect(world.asked).toEqual(["invalidate", "retry", "invalidate"]);
  await act(async () => root.render(sheet(false)));
  await act(async () => void (await vi.advanceTimersByTimeAsync(90_000)));
  expect(world.asked).toHaveLength(3);
});
