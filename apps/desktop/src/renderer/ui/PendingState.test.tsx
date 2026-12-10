// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PendingState } from "./PendingState";
import { SLOW_MS, STALL_MS } from "./useShownAfter";

let now = 0;

beforeEach(() => {
  now = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pass(ms: number) {
  act(() => {
    now += ms;
    vi.advanceTimersByTime(ms);
  });
}

describe("PendingState", () => {
  it("says what it waits for at 1 s, and stops the ring and says what it still waits for at 15 s", () => {
    const { container } = render(
      <PendingState
        label="Preparing this workspace"
        slow="Checking your files."
        stalled="Still waiting for this workspace."
      />,
    );
    const status = screen.getByRole("status");
    const glyph = () => container.querySelector("svg");

    expect(status.textContent).toBe("Preparing this workspace");
    pass(SLOW_MS);
    expect(status.textContent).toBe("Preparing this workspaceChecking your files.");
    expect(glyph()?.getAttribute("class")).toContain("animate-spin");
    pass(STALL_MS - SLOW_MS);
    expect(status.textContent).toBe("Preparing this workspaceStill waiting for this workspace.");
    expect(glyph()?.getAttribute("class")).toContain("lucide-clock");
    expect(glyph()?.getAttribute("class")).not.toContain("animate-spin");
    expect(status.className).toContain("dohc-reveal-if-slow");
  });
});
