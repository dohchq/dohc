import { useEffect } from "react";

let sheets = 0;

/** Marks a sheet as open. Call the answer once it closes. */
export function holdLinks(): () => void {
  sheets += 1;
  return () => {
    sheets -= 1;
  };
}

/** For every sheet drawn in React Native's Modal, and the sign-in screen: the capture shortcut leaves it as it is. */
export const useHoldsLinks = (open: boolean) =>
  useEffect(() => (open ? holdLinks() : undefined), [open]);

/**
 * The link to open, or "" for none. A new screen would close an open sheet on iOS and open behind it on Android, losing
 * what is typed there, so the app icon's capture shortcut brings the app forward to that sheet instead.
 */
export const routedLink = (link: string): string =>
  sheets > 0 && /^dohc:\/\/\/?capture(?:[/?#]|$)/i.test(link) ? "" : link;
