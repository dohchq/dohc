// @vitest-environment jsdom
// jsdom: makeImageNodeView builds a real <img> element.
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { DecorationSet } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import { BLOCKED_IMAGE_SRC, makeImageNodeView, resolveWorkspaceImageSrc } from "./imageSrc";

describe("resolveWorkspaceImageSrc", () => {
  const ctx = { workspaceId: "ws1", docPath: "notes/plan.md" };

  it("never delegates a path that escapes the workspace boundary", () => {
    let calls = 0;
    expect(
      resolveWorkspaceImageSrc(
        {
          ...ctx,
          resolveWorkspaceAssetUrl: () => {
            calls += 1;
            return "blob:outside";
          },
        },
        "../../outside.png",
      ),
    ).toBe(BLOCKED_IMAGE_SRC);
    expect(calls).toBe(0);
  });
});

describe("makeImageNodeView", () => {
  const node = (src: string): ProseMirrorNode =>
    ({
      type: { name: "image" },
      attrs: { src, alt: "alt text", title: null },
    }) as unknown as ProseMirrorNode;

  it.each(["my%20pic.png", "my%2520pic.png"])(
    "displays %s without changing its Markdown source",
    (src) => {
      const original = node(src);
      const view = makeImageNodeView(() => ({ workspaceId: "ws1", docPath: "notes/plan.md" }))(
        original,
      );
      expect(view.dom.querySelector("img")?.getAttribute("src")).toBe(
        `dohc-file://ws1/notes/${src}`,
      );
      expect(original.attrs.src).toBe(src);
    },
  );

  it("tries an older literal attachment folder once if the Markdown destination is missing", () => {
    const old = node("My%20Images/photo.png");
    const view = makeImageNodeView(() => ({ workspaceId: "ws1", docPath: "notes/plan.md" }))(old);
    const img = view.dom.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("dohc-file://ws1/notes/My%20Images/photo.png");
    img.dispatchEvent(new Event("error"));
    const literal = "dohc-file://ws1/notes/My%2520Images/photo.png";
    expect(img.getAttribute("src")).toBe(literal);
    expect(img.hidden).toBe(false);
    view.update?.(old, [], DecorationSet.empty);
    expect(img.getAttribute("src")).toBe(literal);
    img.dispatchEvent(new Event("error"));
    expect(img.hidden).toBe(true);
  });

  // The editor reuses a node view when its document moves. The same link can
  // be inside the workspace from one folder and escape it from another, so an
  // update must judge the current context and drop the src it served before.
  it("drops a served src when an update's context makes the link escape", () => {
    let context = { workspaceId: "ws1", docPath: "notes/deep/plan.md" };
    const view = makeImageNodeView(() => context)(node("../../outside.png"));
    const img = view.dom.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("dohc-file://ws1/outside.png");

    context = { workspaceId: "ws1", docPath: "notes/plan.md" };
    expect(view.update?.(node("../../outside.png"), [], DecorationSet.empty)).toBe(true);

    expect(img.hasAttribute("src")).toBe(false);
    expect(img.getAttribute("alt")).toBe("alt text");
  });
});
