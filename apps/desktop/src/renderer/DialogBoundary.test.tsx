// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preloadableDialog } from "./DialogBoundary";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Props = { onClose?: () => void; visible?: boolean };
const loadsOnSecondTry = () =>
  vi
    .fn<() => Promise<(props: Props) => React.ReactNode>>()
    .mockRejectedValueOnce(new Error("could not load"))
    .mockResolvedValue(() => <p>Loaded</p>);

it("shows a dialog that failed to load as a dialog to close or try again", async () => {
  const Dialog = preloadableDialog(loadsOnSecondTry());
  const onClose = vi.fn();
  render(
    <>
      <p>The canvas</p>
      <Dialog onClose={onClose} />
    </>,
  );
  const dialog = await screen.findByRole("dialog", { name: "This view ran into a problem" });
  expect(dialog.textContent).toContain("The rest of dohc keeps working.");
  expect(screen.getByText("The canvas")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledOnce();
  // The dialog listens for Escape just after it shows.
  await act(async () => {});
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Loaded")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows no note for a hidden dialog, and a plain one where there is no way to close", async () => {
  const Dialog = preloadableDialog(loadsOnSecondTry());
  const Content = preloadableDialog(loadsOnSecondTry());
  const onClose = vi.fn();
  const view = render(
    <>
      <Dialog onClose={onClose} visible={false} />
      <Content />
    </>,
  );
  expect(await screen.findAllByRole("alert")).toHaveLength(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<Dialog onClose={onClose} visible />);
  expect(await screen.findByRole("dialog")).toBeTruthy();
});
