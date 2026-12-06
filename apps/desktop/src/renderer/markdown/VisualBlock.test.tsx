// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { IncrementalMarkdownDocument } from "./IncrementalMarkdownDocument";
import { MARKDOWN_COMPONENTS } from "./markdownComponents";
import { MAX_SVG_BYTES, svgDataUrl } from "./VisualBlock";

const token = (n: number) => String(n).padStart(64, "0");
const urlOf = (n: number) => `http://127.0.0.1:5555/v/${token(n)}`;

function stubBridge() {
  let next = 0;
  const visualPreview = vi.fn<DohcDesktopBridge["visualPreview"]>(async (input) => {
    if (input.action === "close") return { kind: "closed" };
    next += 1;
    return { kind: "opened", token: token(next), url: urlOf(next) };
  });
  vi.stubGlobal("dohcDesktop", { platform: "linux", visualPreview });
  return visualPreview;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const READ_MD = [
  "```html-preview",
  "<p>Chart card</p>",
  "```",
  "",
  "```svg",
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 30"><script>window.__ran=1</script><circle cx="15" cy="15" r="10"/></svg>',
  "```",
  "",
  "```html",
  "<p>Regular HTML</p>",
  "```",
].join("\n");

describe("IncrementalMarkdownDocument visual blocks", () => {
  it("renders html-preview click-to-run with workspaceId from context, svg as data-URL img, and plain html as code", async () => {
    const visualPreview = stubBridge();
    const view = render(
      <IncrementalMarkdownDocument
        body={READ_MD}
        components={MARKDOWN_COMPONENTS}
        workspaceId="ws-1"
      />,
    );

    expect(screen.getByText("This preview runs scripts.")).toBeTruthy();
    expect(screen.getByTestId("visual-preview").className).toContain("h-100");
    expect(visualPreview).not.toHaveBeenCalled();

    const img = screen.getByAltText("SVG diagram") as HTMLImageElement;
    expect(img.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(view.container.querySelector("svg script")).toBeNull();
    expect((window as unknown as { __ran?: number }).__ran).toBeUndefined();

    expect(view.container.querySelector("pre")?.textContent).toContain("<p>Regular HTML</p>");

    await userEvent.click(screen.getByRole("button", { name: "Run preview" }));
    const frame = await screen.findByTitle("HTML preview");
    expect(frame.getAttribute("src")).toBe(urlOf(1));
    expect(visualPreview).toHaveBeenCalledWith({
      action: "open",
      workspaceId: "ws-1",
      kind: "inline",
      html: "<p>Chart card</p>",
    });
  });

  it("reads updated workspaceId from React Context even when the chunk cache hits", async () => {
    const visualPreview = stubBridge();
    const first = render(
      <IncrementalMarkdownDocument
        body={"```html-preview\n<p>Cached block</p>\n```"}
        components={MARKDOWN_COMPONENTS}
        workspaceId="ws-alpha"
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Run preview" }));
    await screen.findByTitle("HTML preview");
    expect(visualPreview).toHaveBeenCalledWith(
      expect.objectContaining({ action: "open", workspaceId: "ws-alpha" }),
    );
    first.unmount();

    render(
      <IncrementalMarkdownDocument
        body={"```html-preview\n<p>Cached block</p>\n```"}
        components={MARKDOWN_COMPONENTS}
        imageContext={{ workspaceId: "ws-beta", docPath: "note.md" }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Run preview" }));
    await waitFor(() =>
      expect(visualPreview).toHaveBeenCalledWith(
        expect.objectContaining({ action: "open", workspaceId: "ws-beta" }),
      ),
    );
  });

  it("falls back to plain code when html-preview has no workspaceId or svg is malformed", () => {
    stubBridge();
    const view = render(
      <IncrementalMarkdownDocument
        body={"```html-preview\n<p>No workspace</p>\n```\n\n```svg\n<svg><broken\n```"}
        components={MARKDOWN_COMPONENTS}
      />,
    );
    expect(screen.queryByTestId("markdown-html-preview")).toBeNull();
    expect(screen.queryByAltText("SVG diagram")).toBeNull();
    const pres = Array.from(view.container.querySelectorAll("pre"));
    expect(pres).toHaveLength(2);
    expect(pres[0]!.textContent).toContain("<p>No workspace</p>");
    expect(pres[1]!.textContent).toContain("<svg><broken");
  });

  it("resets inline execution consent when the document changes, while keeping it across edits to the same document", async () => {
    const visualPreview = stubBridge();
    const view = render(
      <IncrementalMarkdownDocument
        body={"```html-preview\n<p>First note v1</p>\n```"}
        components={MARKDOWN_COMPONENTS}
        imageContext={{ workspaceId: "ws-1", docPath: "first.md" }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Run preview" }));
    await screen.findByTitle("HTML preview");
    expect(visualPreview).toHaveBeenCalledWith(
      expect.objectContaining({ action: "open", html: "<p>First note v1</p>" }),
    );

    // Editing the same document preserves consent and refreshes the preview.
    view.rerender(
      <IncrementalMarkdownDocument
        body={"```html-preview\n<p>First note v2</p>\n```"}
        components={MARKDOWN_COMPONENTS}
        imageContext={{ workspaceId: "ws-1", docPath: "first.md" }}
      />,
    );
    await waitFor(() =>
      expect(visualPreview).toHaveBeenCalledWith(
        expect.objectContaining({ action: "open", html: "<p>First note v2</p>" }),
      ),
    );

    // Switching to another document resets consent back to Run preview without opening a frame.
    const callsBeforeSwitch = visualPreview.mock.calls.filter(
      ([arg]) => arg.action === "open",
    ).length;
    view.rerender(
      <IncrementalMarkdownDocument
        body={"```html-preview\n<p>Second note</p>\n```"}
        components={MARKDOWN_COMPONENTS}
        imageContext={{ workspaceId: "ws-1", docPath: "second.md" }}
      />,
    );
    expect(screen.getByRole("button", { name: "Run preview" })).toBeTruthy();
    expect(screen.queryByTitle("HTML preview")).toBeNull();
    expect(visualPreview.mock.calls.filter(([arg]) => arg.action === "open")).toHaveLength(
      callsBeforeSwitch,
    );
  });
});

describe("svgDataUrl", () => {
  it("percent-encodes valid SVG and injects xmlns when missing", () => {
    const result = svgDataUrl('<svg viewBox="0 0 10 10"><rect fill="#ff0000"/></svg>');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.url).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(result.url).not.toContain("#");
    expect(decodeURIComponent(result.url)).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it("rejects empty, malformed, and oversized SVG with clear limit messages", () => {
    expect(svgDataUrl("   ")).toEqual({ ok: false, reason: "This SVG is empty." });
    expect(svgDataUrl("<p>not svg</p>")).toEqual({
      ok: false,
      reason: "This SVG could not be parsed.",
    });
    expect(svgDataUrl("<svg><rect></svg>")).toEqual({
      ok: false,
      reason: "This SVG could not be parsed.",
    });
    const huge = `<svg xmlns="http://www.w3.org/2000/svg">${"a".repeat(MAX_SVG_BYTES)}</svg>`;
    const oversized = svgDataUrl(huge);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.reason).toContain("512 KiB");
    }
  });
});
