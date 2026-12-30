// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { linkResolver } from "@dohc/workspace-contracts/link-resolution";
import { parseRichdocMarkdown, yDocToMarkdown } from "@dohc/ydoc-projection";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubEditorLayout } from "../editor/editorLayout.testSupport";
import { liveNote } from "../editor/liveNote.testSupport";
import { MarkdownEditor } from "../editor/MarkdownEditor";
import { canvasPages } from "./canvasPages";

const fair = "canvas-40474969-0000-4000-8000-000000000000";
const shop = "canvas-8b1f0c2e-0000-4000-8000-000000000000";
const titles = new Map([
  [fair, "Print fair"],
  [shop, "Shop"],
]);
const canvasFiles = [
  `${fair}/canvas.dohc.json`,
  `${fair}/Notes.md`,
  `${fair}/Packing.md`,
  `${shop}/Packing.md`,
  `${shop}/Stock.md`,
];

beforeEach(stubEditorLayout);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function pick(typed: string, name: RegExp, source = `${fair}/Notes.md`, paths = canvasFiles) {
  const files = paths.map((path) => ({ path, kind: "file" as const }));
  const ydoc = liveNote("");
  const view = render(
    <MarkdownEditor
      value=""
      workspaceId="workspace-1"
      path={source}
      onDirty={vi.fn()}
      knownFiles={canvasPages(files, [fair, shop], source, titles)}
      collab={{ ydoc, status: "connected", peerCount: 0, synced: true }}
    />,
  );
  const { editor } = (await screen.findByTestId("markdown-editor")) as TiptapEditorHTMLElement;
  if (!editor) throw new Error("The editor did not mount.");
  act(() => editor.view.dispatch(editor.state.tr.insertText(typed)));
  const option = await screen.findByRole("option", { name });
  const shown = option.textContent;
  fireEvent.click(option);
  act(() => editor.view.dispatch(editor.state.tr.insertText(".")));
  const pill = editor.view.dom.querySelector("[data-wikilink-target]");
  const result = {
    shown,
    text: yDocToMarkdown(ydoc).trimEnd(),
    label: pill?.textContent,
    target: pill?.getAttribute("data-wikilink-target"),
  };
  view.unmount();
  ydoc.destroy();
  return result;
}

it("keeps the picked page when a photo later shares its name", async () => {
  const source = "Start here.md";
  const note = "Trips/Lisboa/Ferry.md";
  const { text, label, target } = await pick("See [[Ferry", /Ferry Trips\/Lisboa\/Ferry/, source, [
    source,
    note,
    "Trips/Lisboa/Photos/Jetty.jpg",
  ]);
  const link = parseRichdocMarkdown(text).content?.[0]?.content?.find(
    (node) => node.type === "wikilink",
  );
  const after = linkResolver([source, note, "Trips/Lisboa/Photos/ferry.jpg"]);
  expect(after.resolve(source, link?.attrs?.target ?? "", "wikilink"), text).toBe(note);
  expect(target).toBe(note);
  expect(label).toBe("Ferry");
  expect(text).toBe("See [[Trips/Lisboa/Ferry.md|Ferry]].");
});

it("leaves typed links alone when a mention picks a page over a local photo", async () => {
  const source = "Trips/Plan.md";
  const typed = "See [[Ferry|river day]], [[ferry.jpg]] and [[First sailing]]. Meet at ";
  const { text } = await pick(typed + "@Ferry", /^Ferry$/, source, [
    source,
    "Trips/ferry.jpg",
    "Ferry.md",
    "Archive/Ferry.md",
  ]);
  expect(text).toBe(typed + "[[/Ferry.md|Ferry]].");
});

it("links a note from the `[[` list by name and shows its canvas, never the folder id", async () => {
  const beside = await pick("[[Pack", /Print fair/);
  expect(beside.text).toBe("[[Packing]].");
  expect(beside.shown).toContain("Print fair");
  expect(beside.shown).not.toContain("canvas-");

  const elsewhere = await pick("[[Sto", /Stock/);
  expect(elsewhere.text).toBe(`[[${shop}/Stock.md|Stock]].`);
  expect(elsewhere.shown).toContain("Shop");

  // Packing beside the note takes the bare name, so Shop's needs its path.
  const shared = await pick("[[Pack", /Shop/);
  expect(shared.text).toBe(`[[${shop}/Packing.md|Packing]].`);
  expect(shared.shown).not.toContain("canvas-");
});
