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
  it("announces a delayed status label without skeleton bars", () => {
    const { container } = render(
      <PendingState layout="panel" testId="pending-test" label="Loading files…" />,
    );

    const status = screen.getByRole("status");
    expect(status.getAttribute("data-testid")).toBe("pending-test");
    expect(status.textContent).toBe("Loading files…");
    expect(status.className).toContain("dohc-reveal-if-slow");
    expect(container.querySelector("[data-pending-state]")).toBe(status);
    expect(container.querySelector(".bg-skeleton")).toBeNull();
  });

  it("renders a silent indicator when no label is given", () => {
    const { container } = render(<PendingState className="px-2 py-1" />);

    expect(screen.queryByRole("status")).toBeNull();
    const pending = container.querySelector("[data-pending-state]");
    expect(pending?.getAttribute("aria-hidden")).toBe("true");
    expect(pending?.textContent).toBe("");
    expect(container.querySelector(".bg-skeleton")).toBeNull();
  });

  it("keeps today's row and sets no timer when a wait gives no steps", () => {
    const { container } = render(<PendingState label="Loading…" />);

    expect(vi.getTimerCount()).toBe(0);
    expect(container.querySelector("[data-pending-state] > span")?.className).toBe(
      "inline-flex items-center gap-2 text-[12px] leading-4 text-muted",
    );
    pass(STALL_MS);
    expect(container.querySelector(".motion-safe\\:animate-spin")).not.toBeNull();
  });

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

  it("speaks its steps even without a label", () => {
    render(<PendingState stalled="Still waiting." />);

    pass(STALL_MS);
    expect(screen.getByRole("status").textContent).toBe("Still waiting.");
  });
});
