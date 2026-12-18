// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  hasPrimaryModifier,
  matchShellShortcut,
  matchShellShortcutChord,
} from "./shortcutRegistry";

describe("shell shortcut matching", () => {
  const press = (key: string, init: KeyboardEventInit = {}) =>
    new KeyboardEvent("keydown", { key, ...init });

  it.each([
    ["darwin", { metaKey: true }, { ctrlKey: true }],
    ["win32", { ctrlKey: true }, { metaKey: true }],
    ["linux", { ctrlKey: true }, { metaKey: true }],
  ] as const)("takes only the %s primary modifier", (platform, primary, other) => {
    expect(hasPrimaryModifier({ metaKey: false, ctrlKey: false, ...primary }, platform)).toBe(true);
    expect(hasPrimaryModifier({ metaKey: false, ctrlKey: false, ...other }, platform)).toBe(false);
    expect(hasPrimaryModifier({ metaKey: true, ctrlKey: true }, platform)).toBe(false);
    expect(matchShellShortcut(press("F", { ...primary, shiftKey: true }), platform)).toBe(
      "show-search",
    );
    expect(matchShellShortcut(press("F", { ...other, shiftKey: true }), platform)).toBeNull();
    expect(matchShellShortcut(press("f", primary), platform)).toBeNull();
    for (const [key, id] of [
      ["n", "new-file"],
      ["p", "quick-open"],
      ["k", "command-palette"],
      ["b", "toggle-sidebar"],
      ["t", "open-home"],
      ["w", "close-tab"],
      [",", "settings"],
      ["\\", "new-editor-group-right"],
      ["z", "history-restore-undo"],
    ] as const) {
      expect(matchShellShortcut(press(key, primary), platform), key).toBe(id);
      expect(matchShellShortcutChord(press(key, primary), platform), key).toBe(id);
      expect(matchShellShortcut(press(key, other), platform), key).toBeNull();
      expect(matchShellShortcutChord(press(key, other), platform), key).toBeNull();
      expect(
        matchShellShortcut(press(key, { metaKey: true, ctrlKey: true }), platform),
        key,
      ).toBeNull();
    }
  });

  it("leaves a tab chord to the control that claimed it", () => {
    const claimed = press("Tab", { ctrlKey: true, cancelable: true });
    claimed.preventDefault();
    expect(matchShellShortcut(claimed, "darwin")).toBeNull();
    expect(matchShellShortcut(claimed, "win32")).toBeNull();
  });
});
