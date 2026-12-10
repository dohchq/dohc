// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVEAL_MS, SLOW_MS, STALL_MS, usePendingPhase } from "./useShownAfter";

let now = 0;

beforeEach(() => {
  now = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pass(ms: number) {
  act(() => {
    now += ms;
    vi.advanceTimersByTime(ms);
  });
}

describe("usePendingPhase", () => {
  it("climbs from quiet to shown, slow and stalled at their thresholds", () => {
    const hook = renderHook(() => usePendingPhase(true));
    expect(hook.result.current).toBe("quiet");
    pass(REVEAL_MS - 1);
    expect(hook.result.current).toBe("quiet");
    pass(1);
    expect(hook.result.current).toBe("shown");
    pass(SLOW_MS - REVEAL_MS - 1);
    expect(hook.result.current).toBe("shown");
    pass(1);
    expect(hook.result.current).toBe("slow");
    pass(STALL_MS - SLOW_MS - 1);
    expect(hook.result.current).toBe("slow");
    pass(1);
    expect(hook.result.current).toBe("stalled");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("goes quiet in the render the wait ends, and the next wait starts from quiet", () => {
    const hook = renderHook(({ active }) => usePendingPhase(active), {
      initialProps: { active: true },
    });
    pass(STALL_MS);
    expect(hook.result.current).toBe("stalled");
    hook.rerender({ active: false });
    expect(hook.result.current).toBe("quiet");
    hook.rerender({ active: true });
    expect(hook.result.current).toBe("quiet");
    pass(REVEAL_MS);
    expect(hook.result.current).toBe("shown");
  });

  it("starts the steps over when restart changes during a wait", () => {
    const hook = renderHook(({ restart }) => usePendingPhase(true, restart), {
      initialProps: { restart: 0 },
    });
    pass(STALL_MS);
    expect(hook.result.current).toBe("stalled");
    hook.rerender({ restart: 1 });
    expect(hook.result.current).toBe("quiet");
    pass(REVEAL_MS);
    expect(hook.result.current).toBe("shown");
    pass(SLOW_MS - REVEAL_MS);
    expect(hook.result.current).toBe("slow");
  });
});
