import { isEditorMenuCommand, type EditorMenuCommand } from "../../ipc/channels";

// Edit > Find reaches the editor that has focus as a DOM event from the
// focused element, so the shell does not load the editor to send it. False
// when focus is outside every editor, so the shell can answer it instead.
const EDITOR_MENU_COMMAND_EVENT = "dohc-editor-menu-command";

export function sendToFocusedEditor(
  command: EditorMenuCommand,
  from: Element | null = document.activeElement,
): boolean {
  return (
    !!from &&
    !from.dispatchEvent(
      new CustomEvent(EDITOR_MENU_COMMAND_EVENT, {
        bubbles: true,
        cancelable: true,
        detail: command,
      }),
    )
  );
}

// `scope` is the whole editor, including its find bar.
export function onEditorMenuCommand(
  scope: HTMLElement,
  run: (command: EditorMenuCommand) => void,
): () => void {
  const listener = (event: Event) => {
    if (!(event instanceof CustomEvent) || !isEditorMenuCommand(event.detail)) return;
    event.stopPropagation();
    event.preventDefault();
    run(event.detail);
  };
  scope.addEventListener(EDITOR_MENU_COMMAND_EVENT, listener);
  return () => scope.removeEventListener(EDITOR_MENU_COMMAND_EVENT, listener);
}
