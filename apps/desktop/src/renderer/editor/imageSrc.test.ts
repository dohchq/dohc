// @vitest-environment jsdom
// jsdom: makeImageNodeView builds a real <img> element.
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { DecorationSet } from "@tiptap/pm/view";
import { describe, expect, it } from "vitest";
import {
  BLOCKED_IMAGE_SRC,
  isWorkspaceRelativeSrc,
  joinWorkspacePath,
  makeImageNodeView,
  resolveWorkspaceImageSrc,
} from "./imageSrc";

describe("isWorkspaceRelativeSrc", () => {
  it("treats scheme-less, non-absolute paths as workspace-relative", () => {
    expect(isWorkspaceRelativeSrc("assets/pic.png")).toBe(true);
    expect(isWorkspaceRelativeSrc("./assets/pic.png")).toBe(true);
  });
});

describe("joinWorkspacePath", () => {
  it("resolves `..` by popping the parent folder (global-folder attachments)", () => {
    expect(joinWorkspacePath("notes/plan.md", "../attachments/pic.png")).toBe(
      "attachments/pic.png",
    );
    expect(joinWorkspacePath("a/b/plan.md", "../../attachments/pic.png")).toBe(
      "attachments/pic.png",
    );
  });
});

describe("resolveWorkspaceImageSrc", () => {
  const ctx = { workspaceId: "ws1", docPath: "notes/plan.md" };

  it("maps a workspace-relative src to a dohc-file URL under the doc folder", () => {
    expect(resolveWorkspaceImageSrc(ctx, "assets/pic.png")).toBe(
      "dohc-file://ws1/notes/assets/pic.png",
    );
  });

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

  it("percent-encodes each path segment", () => {
    expect(resolveWorkspaceImageSrc(ctx, "assets/my pic.png")).toBe(
      "dohc-file://ws1/notes/assets/my%20pic.png",
    );
  });

  it("blocks a src that escapes the workspace root (never returns the raw path)", () => {
    // notes/plan.md +../../outside.png climbs above the root. Returning the raw
    // path would not contain anything: the renderer page has its own base URL
    // (file:// when packaged), so the browser would resolve the escape against
    // the APP directory and decode whatever it found. Blocked → no src at all.
    expect(resolveWorkspaceImageSrc(ctx, "../../outside.png")).toBe(BLOCKED_IMAGE_SRC);
    expect(resolveWorkspaceImageSrc(ctx, "../../../../etc/pic.png")).toBe(BLOCKED_IMAGE_SRC);
    expect(
      resolveWorkspaceImageSrc({ workspaceId: "ws1", docPath: "plan.md" }, "../outside.png"),
    ).toBe(BLOCKED_IMAGE_SRC);
  });
});

describe("makeImageNodeView", () => {
  const node = (src: string): ProseMirrorNode =>
    ({
      type: { name: "image" },
      attrs: { src, alt: "alt text", title: null },
    }) as unknown as ProseMirrorNode;

  it("emits NO src attribute for a blocked (escaping) src", () => {
    // Not `src=""` — an empty src re-requests the page's own URL — and above all
    // not the raw `../../outside.png`, which the app page would resolve against
    // its own directory.
    const view = makeImageNodeView(() => ({
      workspaceId: "ws1",
      docPath: "notes/plan.md",
    }))(node("../../outside.png"));
    const img = view.dom.querySelector("img")!;
    expect(img.hasAttribute("src")).toBe(false);
    expect(img.getAttribute("alt")).toBe("alt text");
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

  // The browser's broken-image icon says nothing about which file is gone, so
  // an image that fails to load names its path, as the page writes it.
  it("names the path of an image that fails to load", () => {
    const view = makeImageNodeView(() => ({ workspaceId: "ws1", docPath: "notes/plan.md" }))(
      node("assets/missing pic.png"),
    );
    const img = view.dom.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("dohc-file://ws1/notes/assets/missing%20pic.png");
    expect(view.dom.textContent).toBe("");

    img.dispatchEvent(new Event("error"));

    expect(img.hidden).toBe(true);
    expect(view.dom.textContent).toBe("dohc could not load this imageassets/missing pic.png");
  });

  it("shows the image again when the link changes to one that loads", () => {
    const view = makeImageNodeView(() => ({ workspaceId: "ws1", docPath: "plan.md" }))(
      node("gone.png"),
    );
    const img = view.dom.querySelector("img")!;
    img.dispatchEvent(new Event("error"));

    expect(view.update?.(node("here.png"), [], DecorationSet.empty)).toBe(true);
    expect(img.getAttribute("src")).toBe("dohc-file://ws1/here.png");
    expect(img.hidden).toBe(false);
    expect(view.dom.textContent).toBe("");
  });

  it("says a blocked image is outside the workspace", () => {
    const view = makeImageNodeView(() => ({ workspaceId: "ws1", docPath: "plan.md" }))(
      node("../outside.png"),
    );
    expect(view.dom.querySelector("img")!.hidden).toBe(true);
    expect(view.dom.textContent).toBe("This image is outside the workspace../outside.png");
  });
});
