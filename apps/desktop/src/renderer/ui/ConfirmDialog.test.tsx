// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Trash2 } from "lucide-react";
import { ConfirmDialog } from "./ConfirmDialog";

function dialog() {
  const onConfirm = vi.fn();
  render(
    <ConfirmDialog
      icon={Trash2}
      title="Delete notes.md?"
      confirmLabel="Delete"
      intent="danger"
      onCancel={() => {}}
      onConfirm={onConfirm}
      testId="confirm"
      cancelTestId="confirm-cancel"
      confirmTestId="confirm-action"
    >
      <p>It moves to the trash.</p>
    </ConfirmDialog>,
  );
  return { onConfirm, confirm: screen.getByTestId("confirm-action") };
}

describe("ConfirmDialog guards against an Enter nobody meant", () => {
  afterEach(cleanup);

  it("ignores a held Enter, which may be the key that opened it", () => {
    const { onConfirm, confirm } = dialog();
    expect(fireEvent.keyDown(confirm, { key: "Enter", repeat: true })).toBe(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
