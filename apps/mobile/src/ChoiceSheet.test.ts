// @vitest-environment jsdom
import { act, createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChoiceSheetHost } from "./ChoiceSheet";
import { choose } from "./confirm";

const native = vi.hoisted(() => ({
  OS: "android",
  ios: vi.fn(),
  back: () => {},
}));

vi.mock("react-native", () => ({
  Platform: native,
  ActionSheetIOS: { showActionSheetWithOptions: native.ios },
  useWindowDimensions: () => ({ height: 320, fontScale: 2 }),
  useColorScheme: () => "light",
  StyleSheet: { create: (styles: object) => styles },
  Modal: ({ children, onRequestClose }: { children: ReactNode; onRequestClose(): void }) => {
    native.back = onRequestClose;
    return children;
  },
  ScrollView: ({ children }: { children: ReactNode }) => h("section", null, children),
  Text: ({ children }: { children: ReactNode }) => h("span", null, children),
  Pressable: (props: {
    children?: ReactNode;
    accessibilityState?: { selected?: boolean };
    onPress(): void;
  }) =>
    h(
      "button",
      { onClick: props.onPress, "aria-selected": props.accessibilityState?.selected },
      props.children,
    ),
}));
vi.mock("react-native-reanimated", () => {
  const enter = { duration: () => ({ reduceMotion: () => null }) };
  return {
    default: { View: ({ children }: { children: ReactNode }) => children },
    FadeIn: enter,
    SlideInDown: enter,
    ReduceMotion: {},
  };
});
vi.mock("./motion", () => ({ ENTER_MS: 130, MOVE_MS: 160 }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("./icons", () => ({ Check: () => h("i") }));

const options = [
  { label: "View", selected: true },
  { label: "Edit", selected: false },
];
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.OS = "android";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(ChoiceSheetHost)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps a long prompt and its choices in the same scroll area", async () => {
  const title = "A long name ".repeat(60);
  await act(async () => {
    void choose({ title, message: "Details", options });
  });
  expect(document.querySelector("section")?.textContent).toBe(title + "DetailsViewEdit");
});

it("marks the current choice independently of the button being pressed", async () => {
  let picked!: Promise<number | null>;
  await act(async () => {
    picked = choose({ options });
  });
  const selected = document.querySelector("button[aria-selected=true]");
  expect(selected?.textContent).toBe("View");
  expect(selected?.querySelector("i")).toBeTruthy();
  await act(async () =>
    document.querySelector<HTMLButtonElement>("button[aria-selected=false]")!.click(),
  );
  expect(await picked).toBe(1);
});

it("ignores Back from a replaced menu and still answers the new one", async () => {
  let first!: Promise<number | null>;
  let next!: Promise<number | null>;
  await act(async () => {
    first = choose({ options });
  });
  const lateBack = native.back;
  await act(async () => {
    next = choose({ options });
  });
  expect(await first).toBeNull();
  await act(async () => lateBack());
  const row = document.querySelector("section button");
  expect(row).toBeTruthy();
  await act(async () => (row as HTMLButtonElement).click());
  expect(await next).toBe(0);
});

it("marks only the selected iOS action and keeps the native indices", async () => {
  native.OS = "ios";
  const picked = choose({ options });
  const [sheet, answer] = native.ios.mock.calls[0]!;
  expect(sheet.options).toEqual(["✓ View", "Edit", "Cancel"]);
  answer(1);
  expect(await picked).toBe(1);
});
