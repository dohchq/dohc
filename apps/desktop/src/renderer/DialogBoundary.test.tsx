// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeTopOverlay } from "./overlayStack";
import { Overlay } from "./Overlay";
import { preloadableDialog } from "./DialogBoundary";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Props = { onClose?: () => void };
const loadsOnSecondTry = () =>
  vi
    .fn<() => Promise<(props: Props) => React.ReactNode>>()
    .mockRejectedValueOnce(new Error("could not load"))
    .mockResolvedValue(() => <p>Loaded</p>);

it("closes a loading review before the panel under it", () => {
  const Dialog = preloadableDialog<Props>(() => new Promise(() => {}), "Opening review…");
  const closePanel = vi.fn();
  const closeReview = vi.fn();
  render(
    <>
      <Overlay onClose={closePanel}>History</Overlay>
      <Dialog onClose={closeReview} />
    </>,
  );
  act(() => {
    closeTopOverlay();
  });
  expect(closePanel).not.toHaveBeenCalled();
  expect(closeReview).toHaveBeenCalledOnce();
});

it("returns to the opener when a loading dialog was replaced by its contents", async () => {
  const Dialog = preloadableDialog<Props>(
    async () =>
      ({ onClose }) => <Overlay onClose={onClose}>Choose a path</Overlay>,
    "Opening…",
  );
  const button = <button>Play</button>;
  const { rerender } = render(<>{button}</>);
  const opener = screen.getByRole("button");
  opener.focus();
  rerender(
    <>
      {button}
      <Dialog onClose={() => {}} />
    </>,
  );
  expect(screen.getByText("Opening…")).toBeTruthy();
  await screen.findByText("Choose a path");
  rerender(<>{button}</>);
  await act(async () => {});
  expect(document.activeElement).toBe(opener);
});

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
