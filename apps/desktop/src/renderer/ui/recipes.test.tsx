// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { PanelHeader } from "./recipes";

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
