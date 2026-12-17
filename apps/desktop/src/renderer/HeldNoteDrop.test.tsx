// @vitest-environment jsdom
import { StrictMode, useState } from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { HeldNoteChangeResult } from "../ipc/bridgeContract";
import { HeldNoteDrop } from "./HeldNoteDrop";
import { useShellError } from "./shell/useShellError";
import type { ReportButtonError } from "./collections/useAutomationButtons";
import { WorkspaceErrorToast } from "./workbench/NoticeCenter";

// What a view's onError gets from its notice owner: no kind, and an identity
// when the view names what failed.
const buttonError =
  (shell: ReturnType<typeof useShellError>): ReportButtonError =>
  (fallback, error, retry, identity) =>
    shell.reportShellError(fallback, error, retry, undefined, identity);

const heldNoteChange = vi.hoisted(() => vi.fn());
vi.mock("./bridge", () => ({ bridge: () => ({ heldNoteChange }) }));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});
const token = "a".repeat(64);
const review: HeldNoteChangeResult = {
  path: "note.md",
  token,
  authors: [{ name: "Ice" }, { name: "Codex" }],
  held: true,
  historyMomentId: null,
};

function Harness() {
  const notices = useShellError("workspace");
  const [held, setHeld] = useState(true);
  return (
    <>
      {held ? (
        <HeldNoteDrop
          workspaceId="workspace"
          path="note.md"
          onError={buttonError(notices)}
          onNotice={(message, undo) => {
            setHeld(false);
            notices.showSuccessNotice(message, undo);
          }}
        />
      ) : null}
      {notices.shellErrors.map((error) => (
        <WorkspaceErrorToast
          key={error.id}
          error={{ ...error, canRetry: error.retry !== null, actionLabel: error.action?.label }}
          onAction={notices.runShellErrorAction}
          onRetry={notices.retryShellError}
        />
      ))}
    </>
  );
}

it("names the waiting authors, cancels safely, and offers Undo after the band disappears", async () => {
  const user = userEvent.setup();
  heldNoteChange.mockImplementation(async (input: { action: string }) => ({
    ...review,
    held: input.action !== "drop",
    historyMomentId: input.action === "review" ? null : "history",
  }));
  render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  );
  await user.click(screen.getByRole("button", { name: "Drop" }));
  const dialog = await screen.findByRole("dialog", { name: "Drop the held change?" });
  expect(within(dialog).getByText("Waiting edits by Ice, Codex.")).toBeTruthy();
  expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toContain(
    "Waiting edits by Ice, Codex.",
  );
  expect(
    within(dialog).getByText(
      "The note returns to the file on disk, and if shared, dohc removes the waiting edits for everyone. History keeps the waiting text, and Undo restores it as held.",
    ),
  ).toBeTruthy();
  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(heldNoteChange.mock.calls.map(([input]) => input.action)).toEqual(["review"]);
  await user.click(screen.getByRole("button", { name: "Drop" }));
  await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Drop" }));
  const toast = await screen.findByRole("status");
  expect(toast.textContent).toContain("Dropped the held change");
  await user.click(within(toast).getByRole("button", { name: "Undo" }));
  await waitFor(() =>
    expect(heldNoteChange.mock.calls.map(([input]) => input.action)).toEqual([
      "review",
      "review",
      "drop",
      "undo",
    ]),
  );
  expect(heldNoteChange.mock.calls.at(-1)?.[0]).toEqual({
    workspaceId: "workspace",
    path: "note.md",
    action: "undo",
    token,
  });
  await screen.findByText("Restored the held change");
});
