// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import css from "../styles.css?raw";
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

  it("lands on the step for the time that passed when a tick runs late", () => {
    const hook = renderHook(() => usePendingPhase(true));
    act(() => {
      now = STALL_MS + 1_000;
      vi.advanceTimersByTime(REVEAL_MS);
    });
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

  it("keeps counting when a wait ends and the next starts in the same commit", () => {
    const hook = renderHook(() => {
      const [active, setActive] = useState(true);
      return { phase: usePendingPhase(active), setActive };
    });
    pass(SLOW_MS);
    act(() => {
      hook.result.current.setActive(false);
      hook.result.current.setActive(true);
    });
    expect(hook.result.current.phase).toBe("slow");
  });

  it("sets no timer and renders once for a wait that never starts", () => {
    let renders = 0;
    renderHook(() => {
      renders += 1;
      return usePendingPhase(false);
    });
    expect(renders).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("matches the stylesheet's reveal delay", () => {
    const reveal = /\.dohc-reveal-if-slow\s*\{\s*animation:([^;]+);/.exec(css)?.[1];
    const times = reveal?.match(/\d+ms/g);
    expect(times?.[1]).toBe(`${REVEAL_MS}ms`);
  });
});
