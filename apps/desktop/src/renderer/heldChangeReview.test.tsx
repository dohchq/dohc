// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HeldChangeDialog } from "./heldChangeReview";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("retries the held change and drops the previous comparison when the next note has none", async () => {
  const readHeldChange = vi
    .fn()
    .mockRejectedValueOnce(new Error("Busy"))
    .mockResolvedValueOnce({ change: { path: "a.md", file: "Before", held: "After" } })
    .mockResolvedValueOnce({ change: null });
  vi.stubGlobal("dohcDesktop", { platform: "win32", readHeldChange });
  const dialog = (path: string) => (
    <WorkspaceSessionProvider workspaceId="home">
      <HeldChangeDialog workspaceId="home" path={path} onClose={vi.fn()} />
    </WorkspaceSessionProvider>
  );
  const view = render(dialog("a.md"));
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  const diff = await screen.findByTestId("held-change-diff");
  expect(diff.textContent).toContain("Before");
  expect(diff.textContent).toContain("After");
  view.rerender(dialog("b.md"));
  expect(screen.queryByTestId("held-change-diff")).toBeNull();
  await screen.findByTestId("held-change-gone");
});
