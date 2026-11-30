// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { NumberCell, PanelHeader, StatusMark } from "./recipes";

it("puts a header's leading part before its title, and its actions after", () => {
  const { container } = render(
    <PanelHeader
      leading={<button type="button">Back</button>}
      title="Kyoto day plan"
      actions={<button type="button">Save</button>}
    />,
  );
  const header = container.querySelector("header")!;
  expect([...header.children].map((child) => child.textContent)).toEqual([
    "Back",
    "Kyoto day plan",
    "Save",
  ]);
  expect(header.querySelector("h2")?.textContent).toBe("Kyoto day plan");
});

it("groups a number and keeps its fraction", () => {
  const format = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });
  const { container } = render(<NumberCell value={1234567.891} format={format} />);
  expect(container.textContent).toBe("1,234,567.891");
  expect(container.firstElementChild?.className).toContain("tabular-nums");
  expect(container.firstElementChild?.className).toContain("text-right");
});

it("shows an empty number as nothing, and zero as zero", () => {
  expect(render(<NumberCell value={null} />).container.textContent).toBe("");
  expect(render(<NumberCell value={0} />).container.textContent).toBe("0");
});

it("draws a normal state as plain words", () => {
  const { container } = render(<StatusMark tone="normal">Open</StatusMark>);
  expect(container.innerHTML).toBe('<span class="text-[12px] text-muted">Open</span>');
});

it("draws a dot or a fill, never both", () => {
  const dot = render(<StatusMark tone="danger">Failed</StatusMark>).container;
  expect(dot.querySelectorAll(".rounded-full")).toHaveLength(1);
  expect(dot.innerHTML).not.toContain("/8");
  const fill = render(
    <StatusMark tone="danger" form="fill">
      Failed
    </StatusMark>,
  ).container;
  expect(fill.querySelectorAll(".rounded-full")).toHaveLength(0);
  expect(fill.innerHTML).toContain("bg-danger/8");
});
