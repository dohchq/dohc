import { createContext, type ReactNode } from "react";

// A host can recognize a whole text value as a link. Copying and editing
// still use the original text, and other hosts need no link resolver.
export type TextLinkPlace = "board" | "grid" | "record";
export const TextValueLink = createContext<
  ((text: string, place: TextLinkPlace) => ReactNode) | null
>(null);
