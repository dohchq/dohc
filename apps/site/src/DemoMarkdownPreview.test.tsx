// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoMarkdownPreview, toggleTaskItemInMarkdown } from "./DemoMarkdownPreview";

describe("toggleTaskItemInMarkdown", () => {
  it("toggles only the target task checkbox and ignores checkboxes inside code fences", () => {
    const markdown = [
      "```md",
      "- [ ] Not a real task",
      "```",
      "- [x] First task",
      "- [ ] Second task",
      "- [ ] Third task",
    ].join("\n");

    const toggled = toggleTaskItemInMarkdown(markdown, 1, true);
    expect(toggled).toContain("- [ ] Not a real task");
    expect(toggled).toContain("- [x] First task");
    expect(toggled).toContain("- [x] Second task");
    expect(toggled).toContain("- [ ] Third task");

    expect(toggleTaskItemInMarkdown(toggled, 0, false)).toContain("- [ ] First task");
  });

  it("refuses to toggle when expectedText no longer matches the Nth task", () => {
    const edited = "- [ ] Custom first task\n- [ ] Custom second task";
    expect(toggleTaskItemInMarkdown(edited, 1, true, "Ask Mei about Sintra")).toBe(edited);
    expect(toggleTaskItemInMarkdown(edited, 1, true, "Custom second task")).toBe(
      "- [ ] Custom first task\n- [x] Custom second task",
    );
  });
});

describe("DemoMarkdownPreview", () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("handles task toggles and wikilinks without activating TipTap, and activates on prose click", () => {
    const onToggleTask = vi.fn();
    const onOpenWikilink = vi.fn();
    const onActivateEditor = vi.fn();

    act(() => {
      root.render(
        <DemoMarkdownPreview
          value={
            "Five of us in Lisbon.\n\n## Days\nVisit [[Day 1]] and [[Missing]].\n\n- [x] Book flat\n- [ ] Ask Mei"
          }
          knownFiles={[{ path: "Days/Day 1.md", title: "Day 1 - Lisbon" }]}
          onToggleTask={onToggleTask}
          onOpenWikilink={onOpenWikilink}
          onActivateEditor={onActivateEditor}
        />,
      );
    });

    const pills = host.querySelectorAll<HTMLElement>("[data-wikilink-target]");
    expect(pills).toHaveLength(2);
    expect(pills[0]!.textContent).toContain("Day 1 - Lisbon");
    expect(pills[0]!.classList.contains("dohc-wikilink-pill--broken")).toBe(false);
    expect(pills[1]!.classList.contains("dohc-wikilink-pill--broken")).toBe(true);

    act(() => pills[0]!.click());
    expect(onOpenWikilink).toHaveBeenCalledWith("Day 1");
    expect(onActivateEditor).not.toHaveBeenCalled();

    const checkboxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(true);
    expect(checkboxes[1]!.checked).toBe(false);

    act(() => checkboxes[1]!.click());
    expect(onToggleTask).toHaveBeenCalledWith(1, true);
    expect(onActivateEditor).not.toHaveBeenCalled();

    act(() => host.querySelector<HTMLElement>("p")!.click());
    expect(onActivateEditor).toHaveBeenCalledOnce();
  });

  it("renders workspace images through the asset resolver and blocks path traversal", () => {
    const resolve = vi.fn((path: string) =>
      path === "Days/assets/shot.png" ? "blob:demo-shot" : null,
    );
    act(() => {
      root.render(
        <DemoMarkdownPreview
          value={
            "![Tram](assets/shot.png)\n\n![Escape](../../secret.png)\n\n![Wait](assets/late.png)"
          }
          docPath="Days/Day 1.md"
          knownFiles={[]}
          resolveWorkspaceAssetUrl={resolve}
          assetsHydrated={false}
        />,
      );
    });

    const imgs = host.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.getAttribute("src")).toBe("blob:demo-shot");
    expect(imgs[0]!.getAttribute("alt")).toBe("Tram");
    expect(host.textContent).toContain("This image is outside the workspace");
    expect(host.querySelector('[data-demo-image-pending="Days/assets/late.png"]')).not.toBeNull();
  });

  it("renders callouts with desktop callout classes and terminates on bare heading markers", () => {
    act(() => {
      root.render(
        <DemoMarkdownPreview
          value={"# \n\n## \n\n> [!tip] Book early\n> Take tram 28 at sunrise."}
          knownFiles={[]}
        />,
      );
    });

    const callout = host.querySelector<HTMLElement>(".dohc-callout");
    expect(callout?.dataset.calloutType).toBe("tip");
    expect(callout?.querySelector(".dohc-callout-body")).not.toBeNull();
    expect(callout?.querySelector(".dohc-callout-header")?.textContent).toContain("Book early");
    expect(callout?.textContent).toContain("Take tram 28 at sunrise.");
  });
});
