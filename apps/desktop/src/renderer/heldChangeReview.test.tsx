// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HeldChangeCard } from "./heldChangeReview";

afterEach(cleanup);

it("says a change waits to sync as a status, not a failure, and Try again reads it again", () => {
  const onRetry = vi.fn();
  render(
    <HeldChangeCard
      path="docs/readme.md"
      read={{ kind: "ready", change: { path: "docs/readme.md", unavailable: "waitingForSync" } }}
      onRetry={onRetry}
      onClose={vi.fn()}
    />,
  );
  const waiting = screen.getByTestId("held-change-waiting");
  expect(waiting.getAttribute("role")).toBe("status");
  expect(waiting.textContent).toContain("Waiting for edits to sync.");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(within(waiting).getByRole("button", { name: "Try again" }));
  expect(onRetry).toHaveBeenCalledOnce();
});

it("still says a failed read is a failure", () => {
  render(
    <HeldChangeCard
      path="docs/readme.md"
      read={{ kind: "failed" }}
      onRetry={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain("dohc could not read the held change.");
});
