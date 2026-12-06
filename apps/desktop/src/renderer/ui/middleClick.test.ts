import { describe, expect, it, vi } from "vitest";
import { onMiddleAuxClick, onMiddleMouseDown } from "./middleClick";

describe("middle-click handlers", () => {
  it.each([0, 1, 2])("handles button %i only when it is the middle button", (button) => {
    const event = { button, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    const action = vi.fn();

    onMiddleMouseDown(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(button === 1 ? 1 : 0);
    expect(event.stopPropagation).not.toHaveBeenCalled();

    onMiddleAuxClick(action)(event);
    if (button === 1) {
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      expect(event.stopPropagation).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledExactlyOnceWith(event);
    } else {
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopPropagation).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
    }
  });
});
