// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { frontmatterMapValues, setFrontmatterValue } from "@dohc/ydoc-projection/frontmatter-map";
import { PropertiesPanel } from "./PropertiesPanel";

describe("PropertiesPanel", () => {
  afterEach(() => {
    cleanup();
  });

  it("commits a deferred property name just once when Enter moves to its value", async () => {
    const doc = markdownToYDoc("---\ndue date: Friday\n---\n\nBody\n");
    try {
      const user = userEvent.setup();
      render(<PropertiesPanel ydoc={doc} />);
      await user.click(screen.getByRole("button", { name: "Add property" }));
      await user.keyboard("due{Enter}");
      expect(screen.queryAllByText("Duplicate name")).toHaveLength(0);
      expect(screen.getAllByTestId("property-row")).toHaveLength(2);
      expect(document.activeElement).toBe(screen.getByLabelText("Property due value"));
      await user.keyboard("today");
      expect(frontmatterMapValues(doc.getMap("frontmatter"))).toEqual({
        "due date": "Friday",
        due: "today",
      });
    } finally {
      doc.destroy();
    }
  });

  it("keeps another device's new value when a rename lands before the rows refresh", () => {
    const doc = markdownToYDoc("---\nstatus: draft\n---\n\nBody\n");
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
      const { rerender } = render(
        <>
          <PropertiesPanel ydoc={doc} />
        </>,
      );

      act(() => {
        setFrontmatterValue(doc, "status", "ready");
        rerender(
          <>
            <PropertiesPanel ydoc={doc} />
            <RenamesOnCommit />
          </>,
        );
      });

      expect(frontmatterMapValues(doc.getMap("frontmatter"))).toEqual({ phase: "ready" });
    } finally {
      doc.destroy();
    }
  });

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
