// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Editor } from "@tiptap/core";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { BODY_SEQUENCE_FIELD, declareBodySequence } from "@dohc/ydoc-projection/body-sequence-yjs";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { MarkdownEditor } from "./MarkdownEditor";
import { codeBlock, doc, paragraph } from "./testDocs";
import { makeVisualBlockPlugin } from "./visualBlockRender";

type EditorElement = HTMLElement & { editor: Editor };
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

function sequenceDocFromSeed(seed: Uint8Array): Y.Doc {
  const ydoc = new Y.Doc();
  declareBodySequence(ydoc);
  Y.applyUpdate(ydoc, seed);
  docs.push(ydoc);
  return ydoc;
}

function sequenceDoc(markdown: string): Y.Doc {
  return sequenceDocFromSeed(Y.encodeStateAsUpdate(markdownToYDoc(markdown)));
}

function insertAfter(text: Y.Text, needle: string, inserted: string) {
  let index = 0;
  for (const { insert } of text.toDelta() as Array<{ insert: string | object }>) {
    if (typeof insert === "string" && insert.includes(needle)) {
      text.insert(index + insert.indexOf(needle) + needle.length, inserted);
      return;
    }
    index += typeof insert === "string" ? insert.length : 1;
  }
  throw new Error(`No ${needle} found.`);
}

async function getEditor(): Promise<Editor> {
  const el = await waitFor(() => {
    const found = document.querySelector<EditorElement>('[data-testid="markdown-editor"]');
    if (!found?.editor) throw new Error("editor not ready");
    return found;
  });
  return el.editor;
}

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

  it("expands source on Edit source and collapses again when cursor leaves the fence", async () => {
    stubBridge();
    const view = render(
      <MarkdownEditor
        value={SAMPLE_MD}
        onDirty={vi.fn()}
        workspaceId="ws-1"
        path="notes/visuals.md"
        knownFiles={[]}
      />,
    );
    const editor = await getEditor();
    const htmlCard = await screen.findByTestId("markdown-html-preview");
    const editBtn = htmlCard.querySelector("button")!;
    expect(editBtn.textContent).toBe("Edit source");

    const htmlPre = () =>
      Array.from(view.container.querySelectorAll("pre")).find((pre) =>
        pre.textContent?.includes("Interactive chart"),
      )!;
    expect(htmlPre().classList.contains("dohc-mermaid-collapsed")).toBe(true);

    await userEvent.click(editBtn);
    await waitFor(() => {
      expect(htmlPre().classList.contains("dohc-mermaid-collapsed")).toBe(false);
    });

    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
    });
    await waitFor(() => {
      expect(htmlPre().classList.contains("dohc-mermaid-collapsed")).toBe(true);
    });
  });

  it("keeps a mounted html-preview alive across edits above it and remote Y.Doc updates", async () => {
    const visualPreview = stubBridge();
    const ydoc = sequenceDoc(SAMPLE_MD);
    const peer = sequenceDocFromSeed(Y.encodeStateAsUpdate(ydoc));
    ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "relay") Y.applyUpdate(peer, update, "relay");
    });
    peer.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "relay") Y.applyUpdate(ydoc, update, "relay");
    });

    render(
      <MarkdownEditor
        value=""
        onDirty={vi.fn()}
        workspaceId="ws-1"
        path="notes/live.md"
        knownFiles={[]}
        collab={{ ydoc, status: "connected", peerCount: 1, synced: true }}
      />,
    );
    const editor = await getEditor();
    await userEvent.click(await screen.findByRole("button", { name: "Run preview" }));
    const frameBefore = await screen.findByTitle("HTML preview");
    expect(frameBefore.getAttribute("src")).toBe(urlOf(1));

    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("Edited ", 1));
    });
    expect(screen.getByTitle("HTML preview")).toBe(frameBefore);
    expect(visualPreview).toHaveBeenCalledTimes(1);

    act(() => {
      insertAfter(peer.getText(BODY_SEQUENCE_FIELD), "Lead", " remotely");
    });
    await waitFor(() => {
      expect(editor.state.doc.textContent).toContain("Lead remotely");
    });
    const frameAfter = await screen.findByTitle("HTML preview");
    expect(frameAfter).toBe(frameBefore);
    expect(frameAfter.getAttribute("src")).toBe(urlOf(1));
    expect(visualPreview).toHaveBeenCalledTimes(1);
  });

  it("falls back to code and error message for malformed svg blocks in the editor", async () => {
    stubBridge();
    render(
      <MarkdownEditor
        value={"```svg\n<svg><broken\n```"}
        onDirty={vi.fn()}
        workspaceId="ws-1"
        path="notes/broken.md"
        knownFiles={[]}
      />,
    );
    expect(await screen.findByText("This SVG could not be parsed.")).toBeTruthy();
    expect(screen.queryByAltText("SVG diagram")).toBeNull();
  });
});

describe("makeVisualBlockPlugin reconciliation", () => {
  it("preserves widget ids across edits above/below and full-doc replacements, and mints new ids on language change", () => {
    const plugin = makeVisualBlockPlugin();
    let state = EditorState.create({
      doc: doc(
        paragraph("lead"),
        codeBlock("<p>hi</p>", "html-preview"),
        codeBlock("<svg></svg>", "svg"),
        codeBlock("<p>plain</p>", "html"),
        paragraph("after"),
      ),
      plugins: [plugin],
    });
    const ids = () => plugin.getState(state)!.entries.map(({ id, language }) => ({ id, language }));
    const initial = ids();
    expect(initial).toHaveLength(2);
    expect(initial.map((e) => e.language)).toEqual(["html-preview", "svg"]);

    const tr = state.tr.insertText("x", 1);
    state = state.apply(tr.insertText("y", tr.doc.content.size - 1));
    expect(ids()).toEqual(initial);

    const remote = doc(
      paragraph("lead, edited"),
      codeBlock("<p>hi</p>", "html-preview"),
      codeBlock("<svg></svg>", "svg"),
      paragraph("after, edited"),
    );
    state = state.apply(state.tr.replaceWith(0, state.doc.content.size, remote.content));
    expect(ids()).toEqual(initial);

    const htmlPos = state.doc.child(0).nodeSize;
    state = state.apply(state.tr.setNodeMarkup(htmlPos, undefined, { language: "svg" }));
    expect(ids()[0]!.id).not.toBe(initial[0]!.id);
    expect(ids()[1]!.id).toBe(initial[1]!.id);
  });
});
