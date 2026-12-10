// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SegmentedControl, type SegmentedOption } from "./SegmentedControl";

afterEach(cleanup);

type Size = "small" | "medium" | "large";
const SIZES: ReadonlyArray<SegmentedOption<Size>> = [
  { value: "small", label: "Small" },
  { value: "medium", label: "Medium" },
  { value: "large", label: "Large" },
];

function Harness(props: {
  options?: ReadonlyArray<SegmentedOption<Size>>;
  initial?: Size;
  disabled?: boolean;
  onChange?: (value: Size) => void;
}) {
  const [value, setValue] = useState<Size>(props.initial ?? "small");
  return (
    <SegmentedControl
      label="Size"
      value={value}
      options={props.options ?? SIZES}
      disabled={props.disabled}
      onChange={(next) => {
        props.onChange?.(next);
        setValue(next);
      }}
    />
  );
}

const radio = (name: string) => screen.getByRole("radio", { name });
const checked = () =>
  screen
    .getAllByRole("radio")
    .filter((it) => it.getAttribute("aria-checked") === "true")
    .map((it) => it.textContent);

describe("SegmentedControl", () => {
  it("moves the choice and the focus with the arrow keys, wrapping at the ends", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    radio("Small").focus();
    await user.keyboard("{ArrowRight}");
    expect(checked()).toEqual(["Medium"]);
    expect(document.activeElement).toBe(radio("Medium"));
    await user.keyboard("{ArrowDown}{ArrowRight}");
    expect(checked()).toEqual(["Small"]);
    expect(document.activeElement).toBe(radio("Small"));
    await user.keyboard("{ArrowLeft}");
    expect(checked()).toEqual(["Large"]);
    await user.keyboard("{ArrowUp}");
    expect(checked()).toEqual(["Medium"]);
    expect(document.activeElement).toBe(radio("Medium"));
  });

  it("skips a disabled option from the keyboard and ignores its click", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const options = SIZES.map((option) =>
      option.value === "medium" ? { ...option, disabled: true } : option,
    );
    render(<Harness options={options} onChange={onChange} />);
    expect(radio("Medium").hasAttribute("disabled")).toBe(true);

    await user.click(radio("Medium"));
    expect(onChange).not.toHaveBeenCalled();

    radio("Small").focus();
    await user.keyboard("{ArrowRight}");
    expect(checked()).toEqual(["Large"]);
    await user.keyboard("{ArrowLeft}");
    expect(checked()).toEqual(["Small"]);
    expect(document.activeElement).toBe(radio("Small"));
  });

  it("takes no input while the group is disabled", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness disabled onChange={onChange} />);
    for (const it of screen.getAllByRole("radio")) expect(it.hasAttribute("disabled")).toBe(true);
    await user.click(radio("Large"));
    await user.keyboard("{ArrowRight}{End}");
    expect(onChange).not.toHaveBeenCalled();
    expect(checked()).toEqual(["Small"]);
  });
});
