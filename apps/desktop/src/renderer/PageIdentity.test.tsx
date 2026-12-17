// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { PageIdentity } from "./PageIdentity";
import { parseFrontmatter } from "./markdown/frontmatter";

function ControlledPageIdentity(props: { initialBody: string; stem: string }) {
  const [body, setBody] = useState(props.initialBody);
  return (
    <>
      <PageIdentity body={body} onChange={setBody} filenameStem={props.stem} />
      <output data-testid="current-body">{body}</output>
    </>
  );
}

function currentMeta(): Record<string, unknown> {
  return parseFrontmatter(screen.getByTestId("current-body").textContent ?? "").meta;
}

describe("PageIdentity", () => {
  afterEach(() => {
    cleanup();
  });

  describe("local markdown mode", () => {
    it("writes the title into frontmatter through onChange", async () => {
      const user = userEvent.setup();
      render(<ControlledPageIdentity initialBody={"# Body\n"} stem="note" />);

      await user.type(screen.getByTestId("page-title"), "Roadmap");

      expect(currentMeta().title).toBe("Roadmap");
      expect(screen.getByTestId("current-body").textContent).toContain("# Body\n");
    });

    it.each([false, true])(
      "shows a locked block's title read-only, with no flag (shared: %s)",
      async (shared) => {
        const user = userEvent.setup();
        // Written on one line, the block cannot change one property without
        // rewriting the others.
        const body = "---\n{title: Plan, owner: Sam}\n---\n\n# Body\n";
        const doc = markdownToYDoc(body);
        const onChange = vi.fn();
        try {
          render(
            shared ? (
              <PageIdentity
                ydoc={doc}
                filenameStem="plan"
                file={{ workspaceId: "ws", path: "plan.md" }}
              />
            ) : (
              <PageIdentity
                body={body}
                onChange={onChange}
                filenameStem="plan"
                file={{ workspaceId: "ws", path: "plan.md" }}
              />
            ),
          );
          const title = screen.getByRole("textbox", { name: "Page title" }) as HTMLTextAreaElement;
          expect(title.value).toBe("Plan");
          expect(title.readOnly).toBe(true);
          expect(screen.queryByTestId("page-icon-add")).toBeNull();
          expect(screen.queryByRole("status")).toBeNull();

          await user.type(title, "!");

          expect(title.value).toBe("Plan");
          expect(onChange).not.toHaveBeenCalled();
          expect(screen.queryByRole("status")).toBeNull();
          expect(screen.queryByText("Title and icon are read-only")).toBeNull();
        } finally {
          doc.destroy();
        }
      },
    );
  });

  describe("collab (Y.Map) mode", () => {
    it("sets and removes the icon on the Y.Map without touching other keys", async () => {
      const user = userEvent.setup();
      const doc = new Y.Doc();
      const frontmatter = doc.getMap("frontmatter");
      frontmatter.set("title", "Shared");

      render(<PageIdentity ydoc={doc} filenameStem="note" />);

      await user.click(screen.getByTestId("page-icon-add"));
      await user.click(screen.getByLabelText("Use ⭐"));
      expect(frontmatter.get("icon")).toBe("⭐");

      await user.click(screen.getByTestId("page-icon"));
      await user.click(screen.getByTestId("page-icon-remove"));
      expect(frontmatter.get("icon")).toBeUndefined();
      expect(frontmatter.get("title")).toBe("Shared");
    });
  });
});
