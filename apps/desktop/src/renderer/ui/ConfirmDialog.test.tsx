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
});

describe("ConfirmDialog guards against an Enter nobody meant", () => {
  afterEach(cleanup);

  it("ignores a held Enter, which may be the key that opened it", () => {
    const { onConfirm, confirm } = dialog();
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
