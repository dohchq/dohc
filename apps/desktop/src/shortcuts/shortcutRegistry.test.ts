// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { buildMenuTemplate } from "../window/applicationMenu";
import {
  SHORTCUTS,
  hasPrimaryModifier,
  matchShellShortcut,
  matchShellShortcutChord,
} from "./shortcutRegistry";

function flatten(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? flatten(item.submenu) : []),
  ]);
}

function menu(platform: NodeJS.Platform) {
  const sendCommand = vi.fn();
  const stepZoom = vi.fn();
  const items = flatten(
    buildMenuTemplate({
      isDev: false,
      platform,
      sendCommand,
      editHistory: vi.fn(),
      stepZoom,
      showAbout: vi.fn(),
    }),
  );
  return { items, sendCommand, stepZoom };
}

describe("shortcut menu contract", () => {
  it.each(["win32", "darwin"] as const)(
    "takes a changed registry binding into the %s menu",
    (platform) => {
      const accelerators = SHORTCUTS.settings.accelerators;
      const original = accelerators[0];
      Reflect.set(accelerators, "0", "CommandOrControl+Shift+,");
      try {
        const label = platform === "darwin" ? "Settings…" : "Settings";
        expect(menu(platform).items.find((item) => item.label === label)!.accelerator).toBe(
          "CommandOrControl+Shift+,",
        );
      } finally {
        Reflect.set(accelerators, "0", original);
      }
    },
  );

  it("emits all aliases and leaves native registration only to main and native owners", () => {
    const row = SHORTCUTS.settings;
    const originalOwner = row.owner;
    const originalAccelerators = row.accelerators;
    Reflect.set(row, "accelerators", ["CommandOrControl+,", "CommandOrControl+Alt+,"]);
    try {
      for (const [owner, registerAccelerator] of [
        ["main", undefined],
        ["native", undefined],
        ["document", false],
        ["editor", false],
      ] as const) {
        Reflect.set(row, "owner", owner);
        const { items, sendCommand } = menu("win32");
        const matches = items.filter((item) => item.label?.startsWith("Settings"));
        expect(matches.map((item) => item.accelerator)).toEqual(row.accelerators);
        expect(matches.map((item) => item.visible === false)).toEqual([false, true]);
        for (const item of matches) {
          expect(item.registerAccelerator, owner).toBe(registerAccelerator);
          sendCommand.mockClear();
          item.click!(undefined!, undefined!, undefined!);
          expect(sendCommand).toHaveBeenCalledExactlyOnceWith(undefined, "settings");
        }
      }
    } finally {
      Reflect.set(row, "owner", originalOwner);
      Reflect.set(row, "accelerators", originalAccelerators);
    }
  });
});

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
