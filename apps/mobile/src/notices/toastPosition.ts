/**
 * Bottom offset for the root toast so it clears the canvas controls, any focused composer, and the
 * soft keyboard without covering the input or slipping behind the keyboard.
 */
export function toastBottomOffset({
  bottomInset,
  dockHeight,
  dockOpenedOffset,
  keyboardHeight,
}: {
  bottomInset: number;
  dockHeight: number;
  dockOpenedOffset: number;
  keyboardHeight: number;
}): number {
  const base = bottomInset + 12;
  if (keyboardHeight > 0) {
    const visibleDock =
      dockHeight > 0 ? Math.max(0, dockHeight - Math.max(0, dockOpenedOffset)) : 0;
    return Math.max(base, keyboardHeight + visibleDock + 12);
  }
  if (dockHeight > 0) return Math.max(base, dockHeight + 12);
  return base;
}
