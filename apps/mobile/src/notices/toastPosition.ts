/**
 * Bottom offset for the root toast so it clears the tab bar, any focused docked composer, and the
 * soft keyboard without covering the input or slipping behind the keyboard.
 */
export function toastBottomOffset({
  bottomInset,
  aboveTabs,
  dockHeight,
  dockOpenedOffset,
  keyboardHeight,
  aboveTabsHeight,
}: {
  bottomInset: number;
  aboveTabs: boolean;
  dockHeight: number;
  dockOpenedOffset: number;
  keyboardHeight: number;
  aboveTabsHeight: number;
}): number {
  const base = bottomInset + (aboveTabs ? aboveTabsHeight : 12);
  if (keyboardHeight > 0) {
    const visibleDock =
      dockHeight > 0 ? Math.max(0, dockHeight - Math.max(0, dockOpenedOffset)) : 0;
    return Math.max(base, keyboardHeight + visibleDock + 12);
  }
  if (dockHeight > 0) return Math.max(base, dockHeight + 12);
  return base;
}
