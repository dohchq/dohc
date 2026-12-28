// @vitest-environment jsdom
import { noticesWords } from "@dohc/interface-words/notices";
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { confirm } from "../confirm";
import { createAnswerDrafts } from "./answerDrafts";
import { NeedsYouRow } from "./NeedsYouRow";
import { DraftRecovery } from "./DraftRecovery";

const account = vi.hoisted(() => ({ stores: {}, push: vi.fn() }));
vi.mock("../account/AccountProvider", () => ({
  useAccountStores: () => account.stores,
  useSignIn: () => ({ origin: "https://example.org", userId: "me" }),
}));
vi.mock("../conversation/useOutbox", () => ({
  useOutboxState: () => ({ status: "ready", records: [] }),
}));
vi.mock("expo-router", () => ({ useRouter: () => ({ push: account.push }) }));
vi.mock("../theme", () => ({ useTheme: () => ({}) }));
vi.mock("../confirm", () => ({ confirm: vi.fn() }));
vi.mock("../icons", () => ({ ChevronRight: () => null, CircleHelp: () => null }));
vi.mock("../touch", () => ({ TOUCH: 44, ripple: () => ({}), slopTo: () => ({}) }));
vi.mock("../SpringPressable", () => ({ WIDE_GIVE: 0 }));
vi.mock("../RipplePressable", () => ({
  RipplePressable: ({ children, onPress }: { children: ReactNode; onPress(): void }) =>
    h("button", { onClick: onPress }, children),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  StyleSheet: { create: (s: unknown) => s },
  View: ({ children }: { children: ReactNode }) => h("div", null, children),
  Text: ({ children, selectable }: { children: ReactNode; selectable?: boolean }) =>
    h("span", { "data-selectable": selectable }, children),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps a route from empty Notices, exposes only selectable local text and confirms discard", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const drafts = createAnswerDrafts(null);
  account.stores = { answerDrafts: drafts };
  const screen = document.createElement("div");
  const root = createRoot(screen);
  const draft = {
    selection: { kind: "option", option: "An old remote choice" },
    otherText: "  My text\nwith spacing  ",
    notes: [{ option: "An old remote choice", text: "Keep this part" }],
  } as const;
  const id = "private target";
  try {
    await act(async () => root.render(h(NeedsYouRow)));
    expect(screen.textContent).toBe("");
    await act(async () => drafts.set(id, draft));
    expect(screen.textContent).toBe(noticesWords.answerDrafts(1));
    screen.querySelector("button")!.click();
    expect(account.push).toHaveBeenCalledWith("/needs-you");
    await act(async () =>
      root.render(h(DraftRecovery, { ids: drafts.keys(), drafts, discard: drafts.discard })),
    );
    expect(
      [...screen.querySelectorAll("[data-selectable=true]")].map((el) => el.textContent),
    ).toEqual([draft.otherText, draft.notes[0].text]);
    expect(screen.textContent).not.toContain(id);
    expect(screen.textContent).not.toContain(draft.selection.option);
    expect(screen.querySelector("input, textarea")).toBeNull();
    const buttons = screen.querySelectorAll("button");
    expect([...buttons].map((b) => b.textContent)).toEqual([noticesWords.discardDraft]);
    vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => buttons[0]!.click());
    expect(await drafts.count()).toBe(1);
    await act(async () => buttons[0]!.click());
    expect(await drafts.count()).toBe(0);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ destructive: true }));
  } finally {
    await act(async () => root.unmount());
  }
});
