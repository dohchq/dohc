// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { frontmatterMapValues, setFrontmatterValue } from "@dohc/ydoc-projection/frontmatter-map";
import { PropertiesPanel } from "./PropertiesPanel";
import { parseFrontmatter } from "./markdown/frontmatter";

function propertyValue(key: string): string {
  return (screen.getByLabelText(`Property ${key} value`) as HTMLInputElement).value;
}

describe("PropertiesPanel", () => {
  afterEach(() => {
    cleanup();
  });

  it.each([true])(
    "keeps another device's new value when a rename lands before the rows refresh (live: %s)",
    (live) => {
      const markdown = "---\nstatus: draft\n---\n\nBody\n";
      const doc = markdownToYDoc(markdown);
      const onChange = vi.fn();
      const panel = (body: string) =>
        live ? <PropertiesPanel ydoc={doc} /> : <PropertiesPanel body={body} onChange={onChange} />;
      // Rename after the panel reads the new value, before its effect refreshes
      // the rows, which still hold the value they read.
      function RenamesOnCommit() {
        useLayoutEffect(() => {
          fireEvent.change(screen.getByLabelText("Property 1 name"), {
            target: { value: "phase" },
          });
        }, []);
        return null;
      }
      try {
        const { rerender } = render(<>{panel(markdown)}</>);

        act(() => {
          setFrontmatterValue(doc, "status", "ready");
          rerender(
            <>
              {panel(markdown.replace("draft", "ready"))}
              <RenamesOnCommit />
            </>,
          );
        });

        const saved = live
          ? frontmatterMapValues(doc.getMap("frontmatter"))
          : parseFrontmatter(onChange.mock.lastCall?.[0] ?? "").meta;
        expect(saved).toEqual({ phase: "ready" });
      } finally {
        doc.destroy();
      }
    },
  );

  it("preserves untouched structured YAML values while renaming a property", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <PropertiesPanel
        body={[
          "---",
          "id: note-1",
          "title: Plan",
          "tags:",
          "  - a",
          "  - b",
          "status: draft",
          "---",
          "",
          "# Plan",
          "",
        ].join("\n")}
        onChange={onChange}
      />,
    );

    await user.clear(screen.getByDisplayValue("tags"));
    await user.type(screen.getByLabelText("Property 1 name"), "labels");

    expect(onChange).toHaveBeenLastCalledWith(
      [
        "---",
        "id: note-1",
        "title: Plan",
        "labels:",
        "  - a",
        "  - b",
        "status: draft",
        "---",
        "",
        "# Plan",
        "",
      ].join("\n"),
    );
  });
});

describe("PropertiesPanel's Source button", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows a note you can only view as pills with no +, no × and no edits", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <PropertiesPanel
        body={"---\nid: 01JD8K2V7QX4\nstatus: Draft\nowner: Sam\n---\n\nBody\n"}
        onChange={onChange}
        readOnly
        onShowSource={vi.fn()}
      />,
    );

    expect(screen.getAllByTestId("property-row")).toHaveLength(2);
    expect(screen.queryByTestId("property-add")).toBeNull();
    expect(screen.queryByTestId("property-remove")).toBeNull();
    expect(screen.getByTestId("properties-source")).toBeTruthy();
    await user.type(screen.getByLabelText("Property status value"), "x");
    await user.type(screen.getByLabelText("Property 1 name"), "x");
    await user.tab();
    expect(propertyValue("status")).toBe("Draft");
    expect(onChange).not.toHaveBeenCalled();
  });
});
