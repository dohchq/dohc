// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

  it("keeps the column alignment the author declared", () => {
    const view = renderMarkdown(TABLE);

    const headers = view.container.querySelectorAll("th");
    expect(headers[0]?.style.textAlign).toBe("");
    expect(headers[1]?.style.textAlign).toBe("right");
    const cells = view.container.querySelectorAll("td");
    expect(cells[1]?.style.textAlign).toBe("right");
  });
});

// The editor keeps a resized row's height in a comment above the table and
// sets it on the row: `<tr style="height: 84px">`.
const annotated = (pairs: string) => `<!-- dohc:table row-heights=${pairs} -->\n${TABLE}`;

function rowHeights(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("tr"), (row) => row.style.height);
}

describe("read table row heights", () => {
  it("leaves a malformed comment, or one with no table under it, as text", () => {
    for (const body of [
      annotated("1:84px"),
      annotated("1:8.5"),
      annotated("1:84,"),
      `  ${annotated("1:84")}`,
      "<!-- dohc:table row-heights=1:84 -->\nNot a table.",
      `<!-- note -->\n${TABLE}`,
    ]) {
      const view = renderMarkdown(body);
      expect(rowHeights(view.container).join(""), body).toBe("");
      expect(view.container.textContent, body).toContain(body.trim().split("\n")[0]);
      view.unmount();
    }
    const fenced = renderMarkdown(
      "```\n<!-- dohc:table row-heights=1:84 -->\n| A |\n| --- |\n| a |\n```",
    );
    expect(fenced.container.querySelector("table")).toBeNull();
    expect(fenced.container.querySelector("pre")?.textContent).toContain("row-heights=1:84");
  });

  it("draws the height the document holds now, not one an earlier render parsed", () => {
    const view = renderMarkdown(annotated("1:84"));
    expect(rowHeights(view.container)).toEqual(["", "84px", ""]);

    view.rerender(
      <IncrementalMarkdownDocument body={annotated("1:120")} components={MARKDOWN_COMPONENTS} />,
    );
    expect(rowHeights(view.container)).toEqual(["", "120px", ""]);
    view.rerender(<IncrementalMarkdownDocument body={TABLE} components={MARKDOWN_COMPONENTS} />);
    expect(rowHeights(view.container)).toEqual(["", "", ""]);
  });
});

describe("MARKDOWN_COMPONENTS code blocks", () => {
  const TS_BLOCK = "```typescript\nconst a = 1;\nconst b = `two`;\n```";

  it("copies the block's text", async () => {
    userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const view = renderMarkdown(TS_BLOCK);

    await act(async () => view.getByRole("button", { name: "Copy code" }).click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("const a = 1;\nconst b = `two`;");
  });
});
