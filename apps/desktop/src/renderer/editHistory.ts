import {
  EDIT_HISTORY_COMMANDS,
  EDIT_HISTORY_EVENTS,
  type EditHistoryCommand,
} from "../ipc/channels";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";
import { keepsNativeUndo } from "../editHistoryDispatch";

const EDIT_HISTORY_SCOPE = "data-edit-history";

/**
 * Undo or Redo with focus on an editor group's tabs or on the group itself
 * goes to the page the group shows, as if focus were in it: its editor, or the
 * surface that answers for it. Answers whether the page took it.
 */
export function forwardEditHistory(command: EditHistoryCommand, from: EventTarget | null): boolean {
  // A text field in the tabs, such as a tab's new name, keeps its own undo.
  if (!(from instanceof Element) || keepsNativeUndo(from)) return false;
  const group = from.closest("[data-editor-group-id]");
  if (!group || (from !== group && !from.closest('[role="tablist"]'))) return false;
  const page = group.querySelector(`[${EDIT_HISTORY_SCOPE}], .ProseMirror, .cm-content`);
  if (!page) return false;
  const event = new Event(EDIT_HISTORY_EVENTS[command], { bubbles: true, cancelable: true });
  page.dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * A surface that keeps its own history, such as the Explorer, answers Undo and
 * Redo while focus is inside `scope`: ⌘Z and ⇧⌘Z (Ctrl+Z and Ctrl+Y elsewhere),
 * and Edit > Undo and Redo, which the preload sends as EDIT_HISTORY_EVENTS.
 * `run` answers whether it had something to undo or redo; when it had not, the
 * key and the menu go on as before. A text field inside keeps its own undo.
 */
export function onEditHistory(
  scope: HTMLElement,
  run: (command: EditHistoryCommand) => boolean,
): () => void {
  const answer = (command: EditHistoryCommand, event: Event) => {
    if (event.defaultPrevented || keepsNativeUndo(event.target)) return;
    if (run(command)) event.preventDefault();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    const platform = window.dohcDesktop?.platform;
    if (matchesShortcut(event, "editor-undo", platform)) answer("undo", event);
    else if (matchesShortcut(event, "editor-redo", platform)) answer("redo", event);
  };
  const menu = EDIT_HISTORY_COMMANDS.map(
    (command) => [EDIT_HISTORY_EVENTS[command], (event: Event) => answer(command, event)] as const,
  );
  scope.addEventListener("keydown", onKeyDown);
  for (const [type, listener] of menu) scope.addEventListener(type, listener);
  scope.setAttribute(EDIT_HISTORY_SCOPE, "");
  return () => {
    scope.removeAttribute(EDIT_HISTORY_SCOPE);
    scope.removeEventListener("keydown", onKeyDown);
    for (const [type, listener] of menu) scope.removeEventListener(type, listener);
  };
}

/**
 * Chromium keeps one undo stack for the whole page. With nothing left to undo
 * in the field that has focus, it goes on to the last typing anywhere else,
 * such as a note, and changes it out of sight. It names the editor it is about
 * to change as the event's target, so only the one with focus lets it.
 */
export function initFieldUndo(): () => void {
  const keepOthers = (event: InputEvent) => {
    if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
    const focused = document.activeElement;
    if (event.target === focused) return;
    // A button in a page leaves Undo to the page. A field in it, such as a callout's title, does not.
    if (event.target instanceof Node && event.target.contains(focused) && !keepsNativeUndo(focused))
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  window.addEventListener("beforeinput", keepOthers, true);
  return () => window.removeEventListener("beforeinput", keepOthers, true);
}
