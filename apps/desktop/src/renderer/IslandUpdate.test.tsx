// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IslandUpdateButton, type IslandUpdate } from "./IslandUpdate";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const available: IslandUpdate = {
  kind: "islandUpdate",
  state: "available",
  finish: false,
  notes: ["Chapter four: a crossing."],
  changed: ["game/keeper.ts"],
};

function show(update: IslandUpdate, publishOwnerApp = vi.fn()) {
  vi.stubGlobal("dohcDesktop", { publishOwnerApp });
  const onStaged = vi.fn();
  const onRefresh = vi.fn();
  render(
    <IslandUpdateButton
      workspaceId="ws"
      update={update}
      onStaged={onStaged}
      onRefresh={onRefresh}
    />,
  );
  return { publishOwnerApp, onStaged, onRefresh };
}

it("shows what's new and the files Update replaces before it writes anything", async () => {
  const publishOwnerApp = vi.fn(async () => ({ ...available, stage: {} }));
  const { onStaged, onRefresh } = show(available, publishOwnerApp);
  fireEvent.click(screen.getByRole("button", { name: "Update available" }));
  // Opening checks again, so a refusal the player has since resolved in this window clears.
  expect(onRefresh).toHaveBeenCalledOnce();
  expect(screen.getByText("Chapter four: a crossing.")).toBeTruthy();
  expect(screen.getByTestId("island-update-changed").textContent).toContain("game/keeper.ts");
  expect(screen.getByText(/If this update changes the Collection, you can't undo/)).toBeTruthy();
  expect(publishOwnerApp).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
  });
  expect(publishOwnerApp).toHaveBeenCalledWith({ action: "updateIsland", workspaceId: "ws" });
  expect(onStaged).toHaveBeenCalledOnce();
  expect(onRefresh).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("island-update-dialog")).toBeNull();
});

it("keeps the card open with the reason when the update fails", async () => {
  const { onStaged } = show(
    available,
    vi.fn(async () => {
      throw new Error("The disk is full.");
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Update available" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Update" }));
  });
  expect(screen.getByRole("alert").textContent).toContain("The disk is full.");
  expect(onStaged).not.toHaveBeenCalled();
});

it("says why an update can't apply and offers no Update", () => {
  show({ ...available, refusal: "Switch to Main to update Workshop Island." });
  fireEvent.click(screen.getByRole("button", { name: "Update available" }));
  expect(screen.getByText("Switch to Main to update Workshop Island.")).toBeTruthy();
  expect(screen.getByTestId("island-update-confirm").hasAttribute("disabled")).toBe(true);
});

it("offers Finish update once the files are in place", () => {
  show({ ...available, finish: true, changed: [] });
  fireEvent.click(screen.getByRole("button", { name: "Finish update" }));
  expect(screen.getByTestId("island-update-confirm").textContent).toBe("Finish update");
  expect(screen.queryByTestId("island-update-changed")).toBeNull();
});
