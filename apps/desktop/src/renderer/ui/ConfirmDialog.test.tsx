// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Trash2 } from "lucide-react";
import { ConfirmDialog } from "./ConfirmDialog";

function dialog(overrides: Partial<{ confirmDisabled: boolean; choice: boolean }> = {}) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  render(
    <ConfirmDialog
      icon={Trash2}
      title="Delete notes.md?"
      confirmLabel="Delete"
      intent="danger"
      confirmDisabled={overrides.confirmDisabled}
      onCancel={onCancel}
      onConfirm={onConfirm}
      testId="confirm"
      cancelTestId="confirm-cancel"
      confirmTestId="confirm-action"
    >
      {overrides.choice ? (
        <label>
          <input type="checkbox" /> Keep a copy
        </label>
      ) : (
        <p>It moves to the trash.</p>
      )}
    </ConfirmDialog>,
  );
  return {
    onCancel,
    onConfirm,
    cancel: screen.getByTestId("confirm-cancel"),
    confirm: screen.getByTestId("confirm-action"),
  };
}

describe("ConfirmDialog keys", () => {
  afterEach(cleanup);

  it("starts on the confirm button, so Enter confirms", async () => {
    const user = userEvent.setup();
    const { onCancel, onConfirm, confirm } = dialog();
    expect(document.activeElement).toBe(confirm);
    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels with Escape", async () => {
    const user = userEvent.setup();
    const { onCancel, onConfirm } = dialog();
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog guards against an Enter nobody meant", () => {
  afterEach(cleanup);

  it("ignores a held Enter, which may be the key that opened it", () => {
    const { onConfirm, confirm } = dialog();
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it.each([
    ["a text field", <textarea key="field" aria-label="Note" />],
    [
      "editable text",
      <div
        key="field"
        aria-label="Note"
        role="textbox"
        contentEditable
        suppressContentEditableWarning
      />,
    ],
    // An app's frame may hold a text field the renderer can't see.
    // oxlint-disable-next-line react/iframe-missing-sandbox -- test stand-in with no src
    ["an app's frame", <iframe key="field" title="Note" />],
  ])("keeps focus on its panel when it opens while someone types in %s", async (_name, field) => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const shown = (open: boolean) => (
      <>
        {field}
        {open ? (
          <ConfirmDialog
            icon={Trash2}
            title="Delete 3 kept copies?"
            confirmLabel="Delete"
            intent="danger"
            onCancel={vi.fn()}
            onConfirm={onConfirm}
            testId="confirm"
            cancelTestId="confirm-cancel"
            confirmTestId="confirm-action"
          >
            <p>They can't be restored.</p>
          </ConfirmDialog>
        ) : null}
      </>
    );
    const { rerender } = render(shown(false));
    const typed = document.querySelector<HTMLElement>("[aria-label=Note], iframe[title=Note]")!;
    typed.focus();
    expect(document.activeElement).toBe(typed);
    rerender(shown(true));
    const panel = screen.getByTestId("confirm").parentElement!;
    expect(document.activeElement).toBe(panel);
    expect(
      screen.getByRole("dialog", {
        name: "Delete 3 kept copies?",
        description: "They can't be restored.",
      }),
    ).toBe(panel);
    await user.keyboard("{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByTestId("confirm-cancel"));
    panel.focus();
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(screen.getByTestId("confirm-action"));
  });
});
