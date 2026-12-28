import { createContext } from "react";

// Only the Page on an owned canvas can offer its current passage to Room.
export const AskInRoom = createContext<((passage: string) => void) | null>(null);
