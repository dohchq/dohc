import type { TiptapEditorHTMLElement } from "@tiptap/core";
import type { Selection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { hasPrimaryModifier } from "../../shortcuts/shortcutRegistry";
import { canTakeNotes, type TakeNote } from "./canvasTakesModel";
import type { Placement } from "./types";

// Keep the immutable selection here. The drag carries no workspace path or
// reference, and a drag between editors never has to scan the page's outline.
export type Passage = { note: TakeNote; selection: Selection };

function selectedPassage(view: EditorView, note: TakeNote): Passage | null {
  if (view.isDestroyed || !view.editable || view.composing) return null;
  const { doc, selection } = view.state;
  if (selection.empty) return null;
  const text = doc.textBetween(selection.from, selection.to, "", (node) =>
    node.type.name === "wikilink" ? node.attrs.label || node.attrs.target : "",
  );
  if (!text.trim()) return null;
  return { note, selection };
}

export function stillHere(note: TakeNote, placements: readonly Placement[]) {
  const current = placements.find((p) => p.id === note.id);
  return (
    current?.source?.kind === "file" &&
    current.source.path === note.source.path &&
    current.reference === note.reference
  );
}

function sourceAt(target: EventTarget | null, placements: readonly Placement[]) {
  if (!(target instanceof Element)) return;
  const root = target.closest<TiptapEditorHTMLElement>(".dohc-notion-editor");
  const view = root?.editor?.view;
  if (!root || !view || view.dom !== root || view.isDestroyed || !view.editable) return;
  const id = root.closest<HTMLElement>(".cv-card")?.dataset.cvId;
  const notes = placements.filter((item) => item.id === id);
  if (!canTakeNotes(notes) || !notes[0].reference) return;
  return { view, note: notes[0] };
}

export function keyboardPassage(event: KeyboardEvent, placements: readonly Placement[]) {
  if (
    !event.isTrusted ||
    event.repeat ||
    !event.shiftKey ||
    event.altKey ||
    event.code !== "KeyC" ||
    !hasPrimaryModifier(event, window.dohcDesktop?.platform)
  )
    return;
  const source = sourceAt(event.target, placements);
  if (source && event.target === source.view.dom) return selectedPassage(source.view, source.note);
}

export type PassageDrag = Passage & { marker: string; view: EditorView };

export function startPassage(
  event: DragEvent,
  placements: readonly Placement[],
  remember: (drag: PassageDrag) => void,
) {
  // A native selection can start on the text node inside a paragraph.
  const target = event.target instanceof Text ? event.target.parentElement : event.target;
  if (!event.isTrusted || !(target instanceof Element)) return;
  const source = sourceAt(target, placements);
  if (!source) return;
  const { view, note } = source;
  const handle = target.closest<HTMLElement>(".dohc-block-handle");
  if (!handle && target.closest("a, img, input, textarea, button, [contenteditable=false]")) return;
  // The handle stops propagation. Listen on it after it sets the NodeSelection,
  // or on the editor after ProseMirror starts dragging a text selection.
  (handle ?? view.dom).addEventListener(
    "dragstart",
    (start) => {
      if (start !== event || start.defaultPrevented || !start.dataTransfer || !view.dragging)
        return;
      const passage = selectedPassage(view, note);
      if (!passage || !view.dragging.slice.eq(view.state.selection.content())) return;
      const marker = "application/x-dohc-passage-" + crypto.randomUUID();
      start.dataTransfer.setData(marker, "copy");
      remember({ ...passage, marker, view });
    },
    { once: true },
  );
}
