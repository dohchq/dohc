// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { getDohcProseMirrorSchema, parseRichdocMarkdown } from "@dohc/ydoc-projection";
import { createVisualBlockStore, makeVisualBlockPlugin } from "./visualBlockRender";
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

  it("skips querySelector on unrelated typing before visual blocks and refreshes store if a host detaches", () => {
    const schema = getDohcProseMirrorSchema();
    const doc = schema.nodeFromJSON(
      parseRichdocMarkdown(
        [
          "Lead paragraph for typing",
          "",
          "```svg",
          '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#0ea5e9"/></svg>',
          "```",
          "",
          "```svg",
          '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="15"/></svg>',
          "```",
        ].join("\n"),
      ),
    );
    const store = createVisualBlockStore();
    const hostEl = document.createElement("div");
    document.body.appendChild(hostEl);
    const view = new EditorView(hostEl, {
      state: EditorState.create({
        schema,
        doc,
        plugins: [makeVisualBlockPlugin(store)],
      }),
    });
    expect(store.getSnapshot()).toHaveLength(2);

    let qsCalls = 0;
    const origQs = view.dom.querySelector.bind(view.dom);
    vi.spyOn(view.dom, "querySelector").mockImplementation((sel: string) => {
      if (sel.includes("dohc-visual-block-host")) qsCalls += 1;
      return origQs(sel);
    });

    // Typing before the visual blocks shifts their positions without changing visual blocks
    let pos = 5;
    for (let i = 0; i < 10; i++) {
      view.dispatch(view.state.tr.insertText("x", pos));
      pos += 1;
    }
    expect(qsCalls).toBe(0);
    expect(store.getSnapshot()).toHaveLength(2);

    // Simulate an external DOM redraw detaching a cached host without bumping syncVersion
    const originalHost = store.getSnapshot()[0]!.host;
    const replacementHost = document.createElement("div");
    replacementHost.className = "dohc-visual-block-host";
    replacementHost.dataset.visualId = store.getSnapshot()[0]!.id;
    originalHost.replaceWith(replacementHost);

    view.dispatch(view.state.tr.insertText("y", pos));
    expect(store.getSnapshot()[0]!.host).toBe(replacementHost);

    // Simulate temporary detachment across an intervening transaction followed by reattachment
    const secondHost = store.getSnapshot()[1]!.host;
    const parent1 = replacementHost.parentNode!;
    const next1 = replacementHost.nextSibling;
    const parent2 = secondHost.parentNode!;
    const next2 = secondHost.nextSibling;
    replacementHost.remove();
    secondHost.remove();
    view.dispatch(view.state.tr.setMeta("noop", true));
    expect(store.getSnapshot()).toHaveLength(0);

    // Reattach the original hosts without invoking toDOM, then dispatch an edit before them
    parent1.insertBefore(replacementHost, next1);
    parent2.insertBefore(secondHost, next2);
    view.dispatch(view.state.tr.insertText("z", pos + 1));
    expect(store.getSnapshot()).toHaveLength(2);
    expect(store.getSnapshot()[0]!.host).toBe(replacementHost);
    expect(store.getSnapshot()[1]!.host).toBe(secondHost);

    view.destroy();
    hostEl.remove();
  });
});
