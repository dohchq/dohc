import { createContext } from "react";
import type { SettingsSectionId } from "./settingsRegistry";

/** A part of dohc whose ••• menu offers Customize… into Settings. */
export type CustomizePart = "chats" | "editor";

export interface CustomizeTarget {
  // The Settings section that opens, and the row it brings into view.
  section: SettingsSectionId;
  row: string;
}

export const CUSTOMIZE_TARGETS: Record<CustomizePart, CustomizeTarget> = {
  chats: { section: "general", row: "settings-row-preferred-name" },
  editor: { section: "appearance", row: "settings-row-editor-font" },
};

export const CustomizeContext = createContext<{
  customize: (part: CustomizePart) => void;
} | null>(null);
