import { describe, expect, it } from "vitest";
import { toastBottomOffset } from "./toastPosition";

describe("toastBottomOffset", () => {
  it("sits above the tab bar when on tabs with keyboard closed", () => {
    expect(
      toastBottomOffset({
        bottomInset: 24,
        aboveTabs: true,
        dockHeight: 0,
        dockOpenedOffset: 0,
        keyboardHeight: 0,
        aboveTabsHeight: 92,
      }),
    ).toBe(116);
  });

  it("sits above a docked chat composer with keyboard closed", () => {
    expect(
      toastBottomOffset({
        bottomInset: 24,
        aboveTabs: false,
        dockHeight: 82,
        dockOpenedOffset: 26,
        keyboardHeight: 0,
        aboveTabsHeight: 92,
      }),
    ).toBe(94);
  });

  it("rises above the keyboard when a non-composer field is open", () => {
    expect(
      toastBottomOffset({
        bottomInset: 24,
        aboveTabs: true,
        dockHeight: 0,
        dockOpenedOffset: 0,
        keyboardHeight: 310,
        aboveTabsHeight: 92,
      }),
    ).toBe(322);
  });

  it("rises above both the keyboard and the docked composer without double-counting bottom inset", () => {
    // Gesture nav: insets.bottom=24, dockHeight=82, openedOffset=26 -> visible composer above keyboard is 56.
    expect(
      toastBottomOffset({
        bottomInset: 24,
        aboveTabs: false,
        dockHeight: 82,
        dockOpenedOffset: 26,
        keyboardHeight: 310,
        aboveTabsHeight: 92,
      }),
    ).toBe(310 + 56 + 12);

    // 3-button nav: insets.bottom=48, dockHeight=106, openedOffset=50 -> visible composer above keyboard is 56.
    expect(
      toastBottomOffset({
        bottomInset: 48,
        aboveTabs: false,
        dockHeight: 106,
        dockOpenedOffset: 50,
        keyboardHeight: 334,
        aboveTabsHeight: 92,
      }),
    ).toBe(334 + 56 + 12);
  });
});
