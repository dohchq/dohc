// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { QuickCaptureDialog } from "./QuickCaptureDialog";

const inboxAdd = vi.hoisted(() => vi.fn());
vi.mock("./bridge", () => ({ bridge: () => ({ inboxAdd }) }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function Harness(props: { workspaceId: string }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <QuickCaptureDialog
      workspaceId={props.workspaceId}
      resolveDroppedFilePaths={() => []}
      onClose={() => setOpen(false)}
      onCaptured={() => setOpen(false)}
    />
  ) : (
    <button type="button" onClick={() => setOpen(true)}>
      Reopen
    </button>
  );
}

const title = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Title" });
const note = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Note" });

function pressBackdrop() {
  const backdrop = document.querySelector<HTMLElement>('[data-dohc-modal="true"]')!;
  fireEvent.pointerDown(backdrop);
  fireEvent.click(backdrop);
}

function pasteImage(read: Promise<ArrayBuffer>) {
  const file = { name: "trip.png", type: "image/png", size: 3, arrayBuffer: () => read };
  fireEvent.paste(note(), {
    clipboardData: { items: [{ kind: "file", type: "image/png", getAsFile: () => file }] },
  });
}

it("keeps the draft through a backdrop press and Escape, and a reopen shows it", async () => {
  const user = userEvent.setup();
  render(<Harness workspaceId="kept" />);
  await user.type(title(), "Trip");
  await user.type(note(), "Pack the tent");
  await user.click(title());

  pressBackdrop();
  expect(document.activeElement).toBe(note());

  await user.keyboard("{Escape}");
  expect(screen.queryByTestId("quick-capture-dialog")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Reopen" }));

  expect(title().value).toBe("Trip");
  expect(note().value).toBe("Pack the tent");
});

it("keeps each workspace's draft apart", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<Harness workspaceId="first" />);
  await user.type(note(), "First note");
  rerender(<Harness workspaceId="second" />);
  expect(note().value).toBe("");
  rerender(<Harness workspaceId="first" />);
  expect(note().value).toBe("First note");
});

it("throws the draft away on Cancel, and drops a paste that finishes after it", async () => {
  const user = userEvent.setup();
  render(<Harness workspaceId="cancelled" />);
  await user.type(note(), "Not this");
  let finishRead!: (bytes: ArrayBuffer) => void;
  pasteImage(new Promise((resolve) => (finishRead = resolve)));

  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await act(async () => finishRead(new Uint8Array([1, 2, 3]).buffer));
  await user.click(screen.getByRole("button", { name: "Reopen" }));

  expect(note().value).toBe("");
  expect(screen.queryByTestId("quick-capture-attachments")).toBeNull();
  pressBackdrop();
  expect(screen.queryByTestId("quick-capture-dialog")).toBeNull();
});

it("keeps a paste that finishes after Escape", async () => {
  const user = userEvent.setup();
  render(<Harness workspaceId="escaped" />);
  let finishRead!: (bytes: ArrayBuffer) => void;
  pasteImage(new Promise((resolve) => (finishRead = resolve)));

  await user.keyboard("{Escape}");
  await act(async () => finishRead(new Uint8Array([1, 2, 3]).buffer));
  await user.click(screen.getByRole("button", { name: "Reopen" }));

  expect(screen.getByTestId("quick-capture-attachments").textContent).toContain("trip.png");
});

it("clears the draft once it is captured", async () => {
  const user = userEvent.setup();
  inboxAdd.mockResolvedValue({ path: "Inbox/trip.md", recordId: "r1", title: "Trip" });
  render(<Harness workspaceId="captured" />);
  await user.type(note(), "Book the campsite");

  await user.click(screen.getByRole("button", { name: "Capture" }));
  await user.click(await screen.findByRole("button", { name: "Reopen" }));

  expect(inboxAdd).toHaveBeenCalledWith({ workspaceId: "captured", body: "Book the campsite" });
  expect(note().value).toBe("");
});
