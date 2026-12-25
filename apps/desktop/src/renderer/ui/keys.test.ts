// @vitest-environment jsdom
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { describe, expect, it } from "vitest";
import { isSendKey } from "./keys";

const key = (init: KeyboardEventInit & { keyCode?: number }) => new KeyboardEvent("keydown", init);
const reactKey = (init: KeyboardEventInit & { keyCode?: number }) => {
  const nativeEvent = key(init);
  return {
    key: nativeEvent.key,
    shiftKey: nativeEvent.shiftKey,
    altKey: nativeEvent.altKey,
    keyCode: nativeEvent.keyCode,
    nativeEvent,
  } as unknown as ReactKeyboardEvent;
};

describe("isSendKey", () => {
  it.each([
    ["darwin", "Return sends", { key: "Enter" }, true],
    ["darwin", "⇧↩ starts a line", { key: "Enter", shiftKey: true }, false],
    [
      "darwin",
      "a composing Return confirms the characters",
      { key: "Enter", isComposing: true },
      false,
    ],
    [
      "darwin",
      "a keyCode 229 Return confirms the characters",
      { key: "Enter", keyCode: 229 },
      false,
    ],
  ] as const)("on %s, %s", (platform, _name, init, sends) => {
    expect(isSendKey(reactKey(init), platform)).toBe(sends);
  });
});
