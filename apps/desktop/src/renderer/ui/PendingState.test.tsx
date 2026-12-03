// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PendingState } from "./PendingState";

afterEach(cleanup);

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
});
