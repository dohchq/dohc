import {
  COMMAND_ROWS,
  isStaticCommandId,
  type StaticCommandId,
} from "../renderer/commands/commandRows";
import type { ShortcutId } from "./shortcutRegistry";

// The menu and the site palette also name shortcuts without a command row.
const NAMES = {
  "command-palette": "Command palette",
  "editor-undo": "Undo",
  "editor-redo": "Redo",
  "editor-find": "Find",
  "editor-replace": "Find and replace",
  "find-again-next": "Find next",
  "find-again-previous": "Find previous",
} as const satisfies Partial<Record<ShortcutId, string>>;

export function shortcutName(id: keyof typeof NAMES | StaticCommandId): string {
  return isStaticCommandId(id) ? COMMAND_ROWS[id].label : NAMES[id];
}
