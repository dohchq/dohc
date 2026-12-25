import { describe, expect, it } from "vitest";
import { visualFrameCommand } from "../window/createMainWindow";
import { canvasNumberKey } from "./canvasNumberKey";

const key = {
  code: "Digit2",
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  repeat: false,
  isComposing: false,
};

describe("canvas number keys", () => {
  it.each([
    ["darwin", { metaKey: true }, { ctrlKey: true }],
    ["win32", { ctrlKey: true }, { metaKey: true }],
  ] as const)("take the primary modifier alone on %s", (platform, primary, other) => {
    for (let number = 1; number <= 9; number++)
      expect(canvasNumberKey({ ...key, ...primary, code: `Digit${number}` }, platform)).toBe(
        number,
      );
    for (const change of [
      { code: "Digit0" },
      { code: "Numpad2" },
      { code: "KeyA" },
      { shiftKey: true },
      // Ctrl+Alt is what AltGr reports, and types characters such as € and @.
      { altKey: true },
      { repeat: true },
      { isComposing: true },
      other,
    ])
      expect(canvasNumberKey({ ...key, ...primary, ...change }, platform)).toBeNull();
    expect(canvasNumberKey({ ...key, ...other }, platform)).toBeNull();
    expect(canvasNumberKey(key, platform)).toBeNull();
  });
});

const input = {
  type: "keyDown",
  key: "2",
  code: "Digit2",
  control: true,
  meta: false,
  shift: false,
  alt: false,
  isAutoRepeat: false,
  isComposing: false,
};

it("leave a visual frame only as the commands dohc knows", () => {
  const host = { isVisualUrl: (url: string | undefined) => url === "visual" };
  const command = (change: Partial<typeof input>, url = "visual") =>
    visualFrameCommand({ ...input, ...change } as Electron.Input, url, "win32", host);
  expect(command({})).toBe("canvas-2");
  expect(command({ key: "9", code: "Digit9" })).toBe("canvas-9");
  expect(command({ key: "/", code: "Slash" })).toBe("toggle-markdown-source");
  expect(command({ key: "a", code: "KeyA" })).toBeNull();
  expect(command({ isAutoRepeat: true })).toBeNull();
  expect(command({}, "elsewhere")).toBeNull();
});
