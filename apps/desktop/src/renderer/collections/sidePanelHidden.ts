import { createContext, useContext } from "react";

// Whether a Collection page's side panel is out of sight, as while About has the place at the right of the page.
// The panel stays mounted, so a record's edits and a new record's draft wait in it. Each panel's own root takes
// the `hidden` attribute, so the row it shares with its view still measures it.
export const SidePanelHidden = createContext(false);

export function useSidePanelHidden(): boolean {
  return useContext(SidePanelHidden);
}
