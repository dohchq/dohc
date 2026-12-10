// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import * as Y from "yjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { PageIdentity } from "./PageIdentity";
import { parseFrontmatter, PROPERTIES_READ_ONLY_REASON } from "./markdown/frontmatter";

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

    it("says the title and icon are read-only when dohc refuses a title change", async () => {
      const user = userEvent.setup();
      // The alias reads the title's anchor, so a new title would rewrite it.
      const body = "---\ntitle: &t Plan\nalias: *t\n---\n\n# Body\n";
      const onChange = vi.fn();
      render(
        <PageIdentity
          body={body}
          onChange={onChange}
          filenameStem="plan"
          file={{ workspaceId: "ws", path: "plan.md" }}
        />,
      );
      expect(screen.queryByText("Title and icon are read-only")).toBeNull();

      await user.type(screen.getByTestId("page-title"), "!");

      expect(onChange).not.toHaveBeenCalled();
      const flag = screen.getByRole("status");
      const label = screen.getByText("Title and icon are read-only");
      expect(flag.contains(label)).toBe(true);
      expect(label.title).toBe(PROPERTIES_READ_ONLY_REASON);
      expect(label.className).toContain("text-warning");
      expect(label.className).not.toContain("text-danger");
      const lock = flag.querySelector("svg.lucide-lock");
      expect(lock?.getAttribute("aria-hidden")).toBe("true");
      expect(lock?.getAttribute("width")).toBe("12");
      const open = screen.getByRole("button", { name: "Open externally" });
      expect(flag.contains(open)).toBe(true);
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

    it("removes the title key when the field is cleared", async () => {
      const user = userEvent.setup();
      render(
        <ControlledPageIdentity initialBody={"---\ntitle: Draft\n---\n\n# Body\n"} stem="note" />,
      );

      await user.clear(screen.getByTestId("page-title"));

      expect(screen.getByTestId("current-body").textContent).toBe("# Body\n");
    });

    it("rejects multi-emoji or text-mixed paste on Enter instead of writing an invalid icon", async () => {
      const user = userEvent.setup();
      render(<ControlledPageIdentity initialBody={"# Body\n"} stem="note" />);

      await user.click(screen.getByTestId("page-icon-add"));
      const input = screen.getByTestId("page-icon-input");
      await user.type(input, "🚀 launch{Enter}");
      expect(currentMeta().icon).toBeUndefined();
      expect(screen.getByTestId("page-icon-picker")).toBeTruthy();

      await user.clear(input);
      await user.type(input, "🚀🔥{Enter}");
      expect(currentMeta().icon).toBeUndefined();
      expect(screen.getByTestId("page-icon-picker")).toBeTruthy();
    });

    it("does not offer editing affordances when read-only", () => {
      render(
        <PageIdentity
          body={"---\ntitle: Locked\n---\n\n# Body\n"}
          onChange={() => {}}
          filenameStem="note"
          readOnly
        />,
      );
      expect((screen.getByTestId("page-title") as HTMLTextAreaElement).readOnly).toBe(true);
      expect(screen.queryByTestId("page-icon-add")).toBeNull();
    });
  });

  describe("collab (Y.Map) mode", () => {
    it("shows and writes the title through the frontmatter Y.Map", async () => {
      const user = userEvent.setup();
      const doc = new Y.Doc();
      const frontmatter = doc.getMap("frontmatter");
      frontmatter.set("id", "n1");
      frontmatter.set("title", "Shared");

      render(<PageIdentity ydoc={doc} filenameStem="note" />);
      expect((screen.getByTestId("page-title") as HTMLTextAreaElement).value).toBe("Shared");

      await user.type(screen.getByTestId("page-title"), "!");

      expect(frontmatter.get("title")).toBe("Shared!");
      expect(frontmatter.get("id")).toBe("n1");
    });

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
