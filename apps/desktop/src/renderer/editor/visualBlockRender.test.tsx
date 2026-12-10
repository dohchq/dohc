// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { MarkdownEditor } from "./MarkdownEditor";

const docs: Y.Doc[] = [];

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

beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
  });
  Object.defineProperty(HTMLElement.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
});

afterEach(() => {
  cleanup();
  while (docs.length > 0) docs.pop()!.destroy();
  vi.unstubAllGlobals();
});

const SAMPLE_MD = [
  "Lead paragraph",
  "",
  "```html-preview",
  "<p>Interactive chart</p><script>document.title='ok'</script>",
  "```",
  "",
  "```svg",
  '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#0ea5e9"/></svg>',
  "```",
  "",
  "```html",
  "<div>Plain HTML snippet</div>",
  "```",
  "",
  "Tail paragraph",
].join("\n");

describe("MarkdownEditor visual blocks", () => {
  it("renders html-preview as click-to-run, svg as data-URL img, and keeps ordinary html as plain code", async () => {
    const visualPreview = stubBridge();
    const view = render(
      <MarkdownEditor
        value={SAMPLE_MD}
        onDirty={vi.fn()}
        workspaceId="ws-1"
        path="notes/visuals.md"
        knownFiles={[]}
      />,
    );

    expect(await screen.findByText("This preview runs scripts.")).toBeTruthy();
    expect(screen.queryByTitle("HTML preview")).toBeNull();
    expect(visualPreview).not.toHaveBeenCalled();

    const svgImg = screen.getByAltText("SVG diagram") as HTMLImageElement;
    expect(svgImg.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    expect(decodeURIComponent(svgImg.getAttribute("src")!)).toContain(
      'xmlns="http://www.w3.org/2000/svg"',
    );

    const pres = Array.from(view.container.querySelectorAll("pre"));
    const plainHtmlPre = pres.find((pre) => pre.textContent?.includes("Plain HTML snippet"));
    expect(plainHtmlPre).toBeTruthy();
    expect(plainHtmlPre!.classList.contains("dohc-mermaid-collapsed")).toBe(false);

    const htmlPreviewPre = pres.find((pre) => pre.textContent?.includes("Interactive chart"));
    expect(htmlPreviewPre!.classList.contains("dohc-mermaid-collapsed")).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Run preview" }));
    const frame = await screen.findByTitle("HTML preview");
    expect(frame.getAttribute("src")).toBe(urlOf(1));
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(visualPreview).toHaveBeenCalledWith({
      action: "open",
      workspaceId: "ws-1",
      kind: "inline",
      html: "<p>Interactive chart</p><script>document.title='ok'</script>",
    });
  });
});
