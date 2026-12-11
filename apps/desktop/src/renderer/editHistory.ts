import {
  EDIT_HISTORY_COMMANDS,
  EDIT_HISTORY_EVENTS,
  type EditHistoryCommand,
} from "../ipc/channels";
import { matchesShortcut } from "../shortcuts/shortcutRegistry";

function isTextField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
  );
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
    if (event.defaultPrevented || isTextField(event.target)) return;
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
  return () => {
    scope.removeEventListener("keydown", onKeyDown);
    for (const [type, listener] of menu) scope.removeEventListener(type, listener);
  };
}
