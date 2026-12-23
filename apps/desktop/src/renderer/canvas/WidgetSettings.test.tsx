// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { WidgetFrame } from "./WidgetSettings";

it("keeps its menu closed when its rows go away and come back", () => {
  const frame = (labels: string[]) => (
    <WidgetFrame
      title="Orders"
      actions={labels.map((label) => ({ id: label, label, onSelect: () => {} }))}
    >
      Rose
    </WidgetFrame>
  );
  const { rerender } = render(frame(["Remove"]));
  fireEvent.click(screen.getByRole("button", { name: "Widget settings" }));
  expect(screen.getByRole("menuitem", { name: "Remove", hidden: true })).toBeTruthy();
  rerender(frame([]));
  expect(screen.queryByRole("button", { name: "Widget settings" })).toBeNull();
  rerender(frame(["Remove"]));
  expect(screen.getByRole("button", { name: "Widget settings" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Remove", hidden: true })).toBeNull();
});
