import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SheetModal } from "./FileNameSheet";

const phone = vi.hoisted(() => ({ reduced: false, fontScale: 1 }));
vi.mock("react-native", () => {
  const Box = ({ children, style }: { children: ReactNode; style?: { flexDirection?: string } }) =>
    h(style?.flexDirection === "row" ? "nav" : "div", null, children);
  return {
    Platform: { OS: "ios" },
    useWindowDimensions: () => ({ fontScale: phone.fontScale }),
    useColorScheme: () => "light",
    StyleSheet: { create: (styles: unknown) => styles },
    Modal: ({ children, animationType }: { children: ReactNode; animationType: string }) =>
      h("section", { className: animationType }, children),
    Text: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) =>
      h(accessibilityRole === "header" ? "h1" : "span", null, children),
    View: Box,
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => phone.reduced }));
vi.mock("expo-router", () => ({}));
vi.mock("react-native-keyboard-controller", () => ({}));
vi.mock("../SpringPressable", () => ({
  SpringPressable: ({ children }: { children: ReactNode }) => h("button", null, children),
}));
vi.mock("../backCloses", () => ({ useBackCloses: () => {} }));
vi.mock("../account/AccountProvider", () => ({}));
vi.mock("../haptics", () => ({}));
vi.mock("../notices/Toast", () => ({}));
vi.mock("../workspace/useView", () => ({}));
vi.mock("../server/fileWrites", () => ({}));
vi.mock("../server/workspaceData", () => ({}));

const sheet = () =>
  renderToStaticMarkup(
    h(SheetModal, {
      open: true,
      title: "New page",
      actionLabel: "Create",
      onClose() {},
      onAction() {},
      children: null,
    }),
  );

it("respects Reduce Motion when presenting form sheets", () => {
  phone.reduced = false;
  expect(sheet()).toContain('class="slide"');
  phone.reduced = true;
  expect(sheet()).toContain('class="none"');
});

it("gives the title a separate line from both actions at accessibility sizes", () => {
  phone.fontScale = 1;
  expect(sheet()).toMatch(/<nav>.*Cancel.*<h1>New page<\/h1>.*Create.*<\/nav>/);
  phone.fontScale = 2;
  expect(sheet()).toMatch(/<nav>.*Cancel.*Create.*<\/nav>.*<h1>New page<\/h1>/);
});
