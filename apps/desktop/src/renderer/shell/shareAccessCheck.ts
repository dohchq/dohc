import { createContext } from "react";

/**
 * Asks the server whether a received share still gives Edit. A check that
 * can't answer says it does, so a page then gives its own reason. Null in an
 * owned workspace, whose access no one changes.
 */
export const ShareEditStands = createContext<(() => Promise<boolean>) | null>(null);
