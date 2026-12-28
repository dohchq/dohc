// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationWrites } from "./conversationWrites";
import { DecisionCard } from "./DecisionCard";
import { createPollDraftStore, PollDrafts } from "./pollDrafts";
import { useChoose } from "./useOutbox";

vi.mock("react-native", () => {
  const Pass = ({ children }: { children: ReactNode }) => h("div", null, children);
  return {
    Text: Pass,
    View: Pass,
    Platform: { OS: "ios" },
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    StyleSheet: { create: (s: unknown) => s },
    TextInput: ({
      value,
      autoFocus,
      accessibilityLabel,
      onChangeText,
    }: {
      value: string;
      autoFocus: boolean;
      accessibilityLabel: string;
      onChangeText(text: string): void;
    }) =>
      h("textarea", {
        value,
        autoFocus,
        "aria-label": accessibilityLabel,
        onInput: (event: React.FormEvent<HTMLTextAreaElement>) =>
          onChangeText(event.currentTarget.value),
      }),
  };
});
vi.mock("../RipplePressable", () => ({
  RipplePressable: ({
    children,
    disabled,
    onPress,
  }: {
    children: ReactNode;
    disabled: boolean;
    onPress(): void;
  }) => h("button", { disabled, onClick: onPress }, children),
}));
vi.mock("expo-symbols", () => ({ SymbolView: () => null }));
vi.mock("../SpringPressable", () => ({ WIDE_GIVE: 0 }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: { dismiss: vi.fn() } }));
vi.mock("../backCloses", () => ({ useBackCloses: vi.fn() }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../haptics", () => ({ haptics: { tick: vi.fn(), landed: vi.fn(), refused: vi.fn() } }));
vi.mock("../notices/QuestionPictures", () => ({}));
vi.mock("../symbolFallback", () => ({ symbolFallback: () => null }));

let close = async () => {};
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
});

async function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const screen = document.body.appendChild(document.createElement("div"));
  const root = createRoot(screen);
  close = async () => {
    await act(async () => root.unmount());
    screen.remove();
  };
  const drafts = createPollDraftStore();
  const submit = vi.fn<ConversationWrites["submit"]>().mockResolvedValue({ kind: "kept" });
  const writes = { submit, retry: vi.fn(), react: vi.fn(), discard: vi.fn() };
  const place = { threadId: "room", parentMessageId: null };
  function Card({ blocked }: { blocked: boolean }) {
    const actions = useChoose(writes, "home");
    return h(DecisionCard, {
      message: {
        id: "ask",
        author: { id: "agent", kind: "agent", name: "Nova" },
        body: [],
        at: "",
        minute: 0,
      },
      decision: { state: { kind: "open" }, options: ["A", "B"], details: [] },
      keepsDraft: true,
      answers: {
        blocked,
        problems: actions.problems,
        answer: vi.fn(),
        choose: (message, option, body) => actions.choose(place, message.id, option, body),
        answerFreeForm: (message, body) => actions.answerFreeForm(place, message.id, body),
        decline: (message) => actions.decline(place, message.id),
      },
    });
  }
  const show = (key: string, blocked = false) =>
    act(async () => root.render(h(PollDrafts, { value: drafts }, h(Card, { key, blocked }))));
  const field = () => screen.querySelector("textarea");
  const tap = (label: string) =>
    act(async () => {
      const button = [...screen.querySelectorAll("button")].find((b) => b.textContent === label);
      expect(button?.disabled, label).toBe(false);
      button!.click();
    });
  const type = (text: string) =>
    act(async () => {
      const area = field()!;
      area.value = text;
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await show("first");
  return { drafts, submit, show, screen, field, tap, type };
}

it("stages a choice, restores its visible note through interruption, and retries one reply", async () => {
  const { drafts, submit, show, screen, field, tap, type } = await mount();
  expect(screen.textContent).not.toContain("Add a note");
  await tap("A");
  expect(field()).toBeNull();
  await tap("Add a note");
  expect(field()).toBe(document.activeElement);
  expect(field()?.getAttribute("aria-label")).toBe("Note for this choice");
  await type("Keep the newer photos");
  const focused = field();
  await show("first", true);
  expect(field()).toBe(focused);
  expect(screen.textContent).not.toContain("Send answer");
  await show("remounted");
  expect(field()?.value).toBe("Keep the newer photos");
  expect(field()).not.toBe(document.activeElement);
  expect(submit).not.toHaveBeenCalled();
  submit.mockResolvedValueOnce({ kind: "not-kept" });
  await tap("Send answer");
  expect(field()?.value).toBe("Keep the newer photos");
  await tap("Send answer");
  const write = {
    operation: "reply",
    args: {
      threadId: "room",
      body: "A\n\nKeep the newer photos",
      resolves: { messageId: "ask", chosenOption: "A" },
    },
  };
  expect(submit.mock.calls).toEqual([
    ["home", write],
    ["home", write],
  ]);
  expect(drafts.get("ask")).toBeUndefined();
});

it("never carries a note into another choice or a custom reply", async () => {
  const { submit, field, tap, type } = await mount();
  await tap("A");
  await tap("Add a note");
  await type("Only for A");
  await tap("Your own answer");
  expect(field()?.value).toBe("");
  await type("Neither");
  await tap("A");
  expect(field()?.value).toBe("Only for A");
  await tap("B");
  expect(field()).toBeNull();
  await tap("Add a note");
  await type("  \n  ");
  await tap("Send answer");
  expect(submit.mock.calls[0]?.[1]).toMatchObject({
    args: { body: "B", resolves: { messageId: "ask", chosenOption: "B" } },
  });
  await tap("A");
  expect(field()).toBeNull();
  await tap("Add a note");
  await type("Only for A");
  await tap("Your own answer");
  await type("Neither");
  await tap("Send answer");
  expect(submit.mock.calls[1]?.[1]).toEqual({
    operation: "reply",
    args: { threadId: "room", body: "Neither", resolves: { messageId: "ask" } },
  });
});

it("clears staged text on cancel and sends the exact label without opening the field", async () => {
  const { drafts, submit, field, tap, type } = await mount();
  await tap("A");
  await tap("Add a note");
  await type("Discard this");
  await tap("Cancel");
  expect(drafts.get("ask")).toBeUndefined();
  await tap("A");
  expect(field()).toBeNull();
  await tap("Send answer");
  expect(submit).toHaveBeenCalledExactlyOnceWith("home", {
    operation: "reply",
    args: { threadId: "room", body: "A", resolves: { messageId: "ask", chosenOption: "A" } },
  });
});
