import { EDIT_HISTORY_EVENTS, type EditHistoryCommand } from "./ipc/channels";

const NON_TEXT_INPUTS = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * Whether Chromium's own undo belongs to `target`: a field that takes typed
 * text, or a frame, whose document keeps its own. Read by tag, since the
 * preload's isolated world has its own element classes.
 */
export function keepsNativeUndo(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  switch (element?.tagName) {
    case "INPUT":
      return !NON_TEXT_INPUTS.has((element as HTMLInputElement).type);
    case "TEXTAREA":
    case "IFRAME":
    case "FRAME":
      return true;
    default:
      return element?.isContentEditable === true;
  }
}

/**
 * Edit > Undo or Redo from the menu: the focused surface takes it as an
 * EDIT_HISTORY_EVENTS event. Answers whether Chromium's own undo should run,
 * which only a text field or frame no surface took keeps. Anywhere else
 * Chromium would undo the last typing in some other editable on the page.
 */
export function dispatchEditHistory(command: EditHistoryCommand, document: Document): boolean {
  const target = document.activeElement ?? document.body;
  if (!target) return false;
  const event = new Event(EDIT_HISTORY_EVENTS[command], { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return !event.defaultPrevented && keepsNativeUndo(target);
}
