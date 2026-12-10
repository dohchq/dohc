// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect } from "react";
import * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import { frontmatterMapValues, setFrontmatterValue } from "@dohc/ydoc-projection/frontmatter-map";
import { PropertiesPanel } from "./PropertiesPanel";
import { parseFrontmatter, PROPERTIES_READ_ONLY_REASON } from "./markdown/frontmatter";
import { EDGE_DISPLAY, EDGE_MARKDOWN, receivedYDoc } from "./markdown/frontmatter.edge-fixture";

function propertyValue(key: string): string {
  return (screen.getByLabelText(`Property ${key} value`) as HTMLInputElement).value;
}

describe("PropertiesPanel", () => {
  afterEach(() => {
    cleanup();
  });

  it.each([true])("refuses removing an anchor before mutation (shared: %s)", async (shared) => {
    const user = userEvent.setup();
    const initialBody = "---\na: &v .nan\nb: {nested: [*v]}\n---\n\nBody";
    const doc = markdownToYDoc(initialBody);
    const before = Y.encodeStateAsUpdate(doc);
    const onChange = vi.fn();
    try {
      render(
        shared ? (
          <PropertiesPanel ydoc={doc} />
        ) : (
          <PropertiesPanel body={initialBody} onChange={onChange} />
        ),
      );
      await user.click(screen.getByLabelText("Remove property a"));
      expect(screen.getByText("Properties are read-only").title).toBe(PROPERTIES_READ_ONLY_REASON);
      expect(onChange).not.toHaveBeenCalled();
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      expect(yDocToMarkdown(doc)).toBe(`${initialBody}\n`);
    } finally {
      doc.destroy();
    }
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

  describe("renaming a shared property", () => {
    const budget =
      "---\n# Monthly\nbudget: 100 # euros\n# Wi-Fi password\nwifi: hunter2\n---\n\nBody";
    const names = () =>
      screen.getAllByTestId("property-key").map((input) => (input as HTMLInputElement).value);
    async function rename(user: ReturnType<typeof userEvent.setup>, from: string, to: string) {
      const name = screen
        .getAllByTestId("property-key")
        .find((input) => (input as HTMLInputElement).value === from)!;
      await user.clear(name);
      await user.type(name, to);
    }

    it("writes nothing for a duplicate or reserved name, then renames in place", async () => {
      const user = userEvent.setup({ delay: 20 });
      const doc = markdownToYDoc(budget);
      const before = Y.encodeStateAsUpdate(doc);
      try {
        render(<PropertiesPanel ydoc={doc} />);
        await rename(user, "budget", "wifi");
        expect(screen.queryAllByTestId("property-duplicate")).toHaveLength(1);
        await user.clear(screen.getByLabelText("Property 1 name"));
        await user.type(screen.getByLabelText("Property 1 name"), "title");
        expect(screen.getByTestId("property-reserved")).toBeTruthy();
        expect(Y.encodeStateAsUpdate(doc)).toEqual(before);

        await user.clear(screen.getByLabelText("Property 1 name"));
        await user.type(screen.getByLabelText("Property 1 name"), "cost");
        expect(names()).toEqual(["cost", "wifi"]);
        expect(yDocToMarkdown(doc)).toBe(
          "---\n# Monthly\ncost: 100 # euros\n# Wi-Fi password\nwifi: hunter2\n---\n\nBody\n",
        );
      } finally {
        doc.destroy();
      }
    });
  });

  it("keeps hostile keys and exact integers beside an edited local property", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const body = EDGE_MARKDOWN.replace(
      "---\n",
      "---\n__proto__: top-proto\nconstructor: top-constructor\n",
    );
    render(<PropertiesPanel body={body} onChange={onChange} />);
    expect(propertyValue("__proto__")).toBe("top-proto");
    for (const [key, text] of Object.entries(EDGE_DISPLAY)) {
      expect(propertyValue(key), key).toBe(text);
    }

    await user.clear(screen.getByLabelText("Property status value"));
    await user.type(screen.getByLabelText("Property status value"), "ready");

    expect(onChange).toHaveBeenLastCalledWith(body.replace("status: draft", "status: ready"));
  });

  it("shows another device's newer list in place of the typed text, and writes nothing over it", async () => {
    const user = userEvent.setup();
    const doc = receivedYDoc("---\ntags: [kyoto, food]\n---\n\nBody\n");
    const replica = new Y.Doc();
    try {
      render(<PropertiesPanel ydoc={doc} />);
      await user.type(screen.getByLabelText("Property tags value"), ", osaka,");
      Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));

      setFrontmatterValue(replica, "tags", ["paris"]);
      act(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(replica, Y.encodeStateVector(doc))));
      expect(propertyValue("tags")).toBe("paris");
      await user.tab();

      expect(frontmatterMapValues(doc.getMap("frontmatter"))).toEqual({ tags: ["paris"] });
    } finally {
      replica.destroy();
      doc.destroy();
    }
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
