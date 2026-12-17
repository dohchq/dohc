// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncrementalMarkdownDocument } from "./IncrementalMarkdownDocument";
import { MARKDOWN_COMPONENTS } from "./markdownComponents";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const TABLE = ["| Field | Limit |", "| --- | ---: |", "| name | 214 |", "| entry | 1024 |"].join(
  "\n",
);

function renderMarkdown(body: string) {
  return render(<IncrementalMarkdownDocument body={body} components={MARKDOWN_COMPONENTS} />);
}

describe("MARKDOWN_COMPONENTS tables", () => {
  it("renders a GFM table as a table and leaves no pipe syntax on screen", () => {
    const view = renderMarkdown(TABLE);

    const table = view.container.querySelector("table");
    expect(table).not.toBeNull();
    expect(Array.from(table!.querySelectorAll("th")).map((cell) => cell.textContent)).toEqual([
      "Field",
      "Limit",
    ]);
    expect(Array.from(table!.querySelectorAll("td")).map((cell) => cell.textContent)).toEqual([
      "name",
      "214",
      "entry",
      "1024",
    ]);
    expect(table!.querySelectorAll("tr")).toHaveLength(3);

    expect(view.container.textContent).not.toContain("|");
    expect(view.container.textContent).not.toContain("---");
  });
});
