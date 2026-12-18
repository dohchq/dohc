// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasListFilter } from "./CanvasShell";

vi.mock("../bridge", () => ({ bridge: () => ({ platform: "win32" }) }));
afterEach(cleanup);

const titles = ["Shop", "Print fair", "Café", "Stock", "Orders", "Fair notes", "Budget"];
const group = titles.map((title) => ({ id: title, title }));

it("filters All canvases without rendering the list's owner, and each group starts unfiltered", () => {
  let owner = 0;
  function Owner({ archive }: { archive: string | null }) {
    owner += 1;
    return (
      <CanvasListFilter key={archive ?? "open"} group={archive ? group.slice(0, 2) : group}>
        {(tab) => (
          <button key={tab.id} className="cv-row">
            {tab.title}
          </button>
        )}
      </CanvasListFilter>
    );
  }
  const { rerender } = render(<Owner archive={null} />);
  const input = screen.getByRole("searchbox", { name: "Filter canvases" });
  expect(input.getAttribute("placeholder")).toBe("Find a canvas");
  expect(screen.getAllByRole("button")).toHaveLength(7);
  fireEvent.change(input, { target: { value: " FAIR " } });
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
    "Print fair",
    "Fair notes",
  ]);
  fireEvent.change(input, { target: { value: "cafe" } });
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Café"]);
  expect(owner).toBe(1);
  // A short group hides the filter until it holds text, and switching groups clears it.
  rerender(<Owner archive="Settled" />);
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(2);
  rerender(<Owner archive={null} />);
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
  expect(screen.getAllByRole("button")).toHaveLength(7);
});
