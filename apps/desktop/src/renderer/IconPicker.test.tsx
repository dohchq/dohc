// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IconPicker } from "./IconPicker";

afterEach(cleanup);

function openPicker() {
  const onChoose = vi.fn();
  const onClose = vi.fn();
  render(<IconPicker icon={undefined} onChoose={onChoose} onRemove={vi.fn()} onClose={onClose} />);
  return { onChoose, onClose, input: screen.getByLabelText("Search or paste an emoji") };
}

it("lets the IME handle Escape before closing the picker", () => {
  const { input, onClose } = openPicker();
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("offers the pasted emoji and picks the best shortcode match with Enter", () => {
  const { input, onChoose } = openPicker();
  fireEvent.change(input, { target: { value: " 👩‍🔬 " } });
  fireEvent.click(screen.getByRole("button", { name: "Use 👩‍🔬" }));
  expect(onChoose).toHaveBeenLastCalledWith("👩‍🔬");
  fireEvent.change(input, { target: { value: " grinNing " } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChoose).toHaveBeenLastCalledWith("😀");
});
